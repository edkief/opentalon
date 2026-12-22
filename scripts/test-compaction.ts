/**
 * Automatic compaction (#110): history only grows between compactions, one
 * happens at the trigger, and a failure loses nothing.
 *
 * Requests go through the real AI SDK and an adapter with a fake `fetch`, and
 * their bodies are compared. The history lives in memory. No network, no database.
 *
 * Run with: pnpm test:compaction
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateText, stepCountIs, tool } from 'ai';
import type { ModelMessage, ToolSet } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { z } from 'zod';
import { nextPromptTokens, planHistoryCut, triggerTokensFor, type CompactionBasis } from '../src/lib/agent/compaction-plan';
import {
  claimCompaction, compactAfterTurn, compactConversation, loadTurnHistory, stopCompaction,
  type AfterTurnOutcome, type CompactorDeps,
} from '../src/lib/agent/compactor';
import { wrapModelWithToolCompression } from '../src/lib/agent/middleware';
import { buildTurnParts, toModelMessages } from '../src/lib/agent/turn-parts';
import { withTurnState } from '../src/lib/agent/volatile-system';
import { enqueueForTurn } from '../src/lib/concurrency/turn-queue';
import { compactionResultText } from '../src/lib/telegram/compaction-notice';
import { configManager } from '../src/lib/config/config-manager';
import type { HistoryRow } from '../src/lib/db/conversation';

const WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'compaction-'));
process.env.AGENT_WORKSPACE = WORKSPACE;
const cfg = configManager.get();
cfg.tools = { ...(cfg.tools ?? {}), agentWorkspace: WORKSPACE };
cfg.llm = { ...(cfg.llm ?? {}), auxModel: undefined };

let failed = 0;
function ok(label: string, condition: boolean): void {
  if (condition) return console.log(`  ✓ ${label}`);
  failed += 1;
  console.error(`  ✗ ${label}`);
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Body = { messages: { role: string; content: unknown }[]; tools?: unknown };
type Reply = { text?: string; call?: string; finish?: string; error?: boolean };

/** A chat with an in-memory history, a fake model server, and turns shaped like the executor's. */
function chat(id: string, triggerTokens: number, keepRecentTokens = 2_000) {
  const rows: (HistoryRow & { compacted: boolean })[] = [];
  let nextId = 1;
  const add = (role: 'user' | 'assistant', content: string, turnId: string | null, parts?: unknown[], at = Date.now() + nextId) => {
    rows.push({ id: nextId++, chatId: id, agentId: 'a', role, content, turnId, parts: parts ?? null, active: true, compacted: false, createdAt: new Date(at) } as HistoryRow);
  };
  const live = () => rows.filter((r) => r.active && !r.compacted).sort((a, b) => +a.createdAt - +b.createdAt || a.id - b.id);
  const deps: CompactorDeps = {
    load: async () => live(),
    replace: async (old, s) => {
      if (old.some((o) => !live().some((r) => r.id === o.id))) return false;
      for (const o of old) rows.find((r) => r.id === o.id)!.compacted = true;
      add('user', s.content, null, undefined, +old[old.length - 1].createdAt - 1);
      return true;
    },
  };

  const bodies: Body[] = [];
  const respond = { next: (_b: Body): Reply | Promise<Reply> => ({ text: 'ok' }) };
  const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Body;
    bodies.push(body);
    const abort = new Promise<never>((_, no) => init?.signal?.addEventListener('abort', () => no(init.signal!.reason)));
    const r = await Promise.race([respond.next(body), abort]);
    if (r.error) return new Response('{"error":{"message":"no"}}', { status: 400, headers: { 'content-type': 'application/json' } });
    const message = r.call
      ? { role: 'assistant', content: null, tool_calls: [{ id: `c${bodies.length}`, type: 'function', function: { name: r.call, arguments: '{}' } }] }
      : { role: 'assistant', content: r.text ?? '' };
    return new Response(JSON.stringify({
      id: 'x', created: 0, model: 'm',
      choices: [{ index: 0, finish_reason: r.finish ?? (r.call ? 'tool_calls' : 'stop'), message }],
      usage: { prompt_tokens: Math.ceil(JSON.stringify(body).length / 3.8), completion_tokens: 10, total_tokens: 0 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const model = { modelString: 'llama/m', model: createOpenAICompatible({ name: 'llama', baseURL: 'http://fake/v1', fetch: fakeFetch })('m') };

  let ran = 0;
  const tools: ToolSet = {
    work: tool({ description: 'Work.', inputSchema: z.object({}), execute: async () => { ran += 1; return `out ${ran} `.repeat(2_000); } }),
    idle: tool({ description: 'Idle.', inputSchema: z.object({}) , execute: async () => 'x' }),
  };
  const system: ModelMessage = { role: 'system', content: 'You are an agent.' };

  let turns = 0;
  /** One turn: `calls` tool steps, then a reply. Returns its first request and what compaction needs. */
  const turn = async (text: string, calls = 0): Promise<{ first: Body; last: Body; basis: CompactionBasis }> => {
    const turnId = `${id}-t${++turns}`;
    const history = live().flatMap((r) => toModelMessages({ role: r.role, content: r.content, parts: r.parts ?? [] }));
    add('user', text, turnId);
    const messages = [system, ...withTurnState([...history, { role: 'user', content: text }], `clock ${turns}`)];
    const from = bodies.length;
    respond.next = () => (bodies.length - from <= calls ? { call: 'work' } : { text: `answer ${turns} `.repeat(20) });
    const result = await generateText({
      model: wrapModelWithToolCompression(model.model, id, { replayed: history.filter((m) => m.role === 'tool').length }),
      messages, tools, toolChoice: 'auto', stopWhen: stepCountIs(calls + 1), maxRetries: 0,
    });
    add('assistant', result.text, turnId, buildTurnParts(result.response.messages));
    return {
      first: bodies[from],
      last: bodies[bodies.length - 1],
      basis: {
        model, system, tools, triggerTokens, keepRecentTokens, rows: history.length + 2,
        nextPromptTokens: nextPromptTokens({
          firstStepTokens: result.steps[0].usage.inputTokens, messages, reply: result.text, responseMessages: result.response.messages,
        }),
      },
    };
  };
  return { id, rows, live, deps, bodies, respond, add, turn, model, toolRuns: () => ran };
}

/** `next` starts with everything `prev` sent before its last user message, and that message without the state. */
function continues(prev: Body, next: Body): boolean {
  const i = prev.messages.findLastIndex((m) => m.role === 'user');
  return next.messages.length > i + 1 && same(prev.messages.slice(0, i), next.messages.slice(0, i))
    && String(prev.messages[i].content).endsWith(String(next.messages[i].content));
}

async function main(): Promise<void> {
  console.log('\n[1] Below the trigger, history only grows');
  {
    const c = chat('grow', 10_000_000);
    const first: Body[] = [];
    for (let i = 0; i < 35; i++) {
      // Some turns call tools with large results, enough to compact them within the turn.
      const t = await c.turn(`question ${i}`, i % 5 === 0 ? 9 : 0);
      first.push(t.first);
      await compactAfterTurn({ chatId: c.id, agentId: 'a', basis: t.basis }, c.deps);
    }
    ok('70 messages, none dropped', c.live().length === 70);
    ok('each turn starts with the previous turn’s history, unchanged', first.every((b, i) => i === 0 || continues(first[i - 1], b)));
    ok('tool definitions stay the same', first.every((b) => same(b.tools, first[0].tools)));

    const from = c.bodies.length;
    const t = await c.turn('long one', 14);
    const steps = c.bodies.slice(from);
    const n = t.first.messages.length;
    ok('a long turn trims its own old tool results', !same(steps[8].messages, t.last.messages.slice(0, steps[8].messages.length)));
    ok('but never the history before it', steps.every((b) => same(b.messages.slice(0, n), t.first.messages)));
  }

  console.log('\n[2] One compaction at the trigger, then stable again');
  {
    const c = chat('trigger', 9_000);
    const events: (string | AfterTurnOutcome)[] = [];
    const reporter = { start: async () => void events.push('start'), end: async (o: AfterTurnOutcome) => void events.push(o) };
    let prev: Body | undefined;
    let summaryRequest: Body | undefined;
    let breaks = 0;
    let before: HistoryRow[] = [];
    for (let i = 0; i < 60 && events.length === 0; i++) {
      const t = await c.turn(`question ${i} ${'detail '.repeat(100)}`);
      if (prev && !continues(prev, t.first)) breaks += 1;
      prev = t.first;
      before = c.live();
      c.respond.next = () => ({ text: '<think>hm</think>THE SUMMARY' });
      const n = c.bodies.length;
      await compactAfterTurn({ chatId: c.id, agentId: 'a', basis: t.basis, reporter }, c.deps);
      if (c.bodies.length > n) summaryRequest = c.bodies[n];
    }
    const [start, end] = events as [string, Extract<AfterTurnOutcome, { ok: true }>];
    ok('it ran once, and was announced before and after', events.length === 2 && start === 'start' && end.ok);
    ok('no turn before it lost its prefix', breaks === 0);
    ok('the reported size drops from the trigger to well below it', end.before >= 9_000 && end.after < 5_000);
    const after = c.live();
    ok('a summary comes first, without the model’s reasoning', after[0].content.endsWith('\n\nTHE SUMMARY'));
    ok('then the newest messages, word for word', after.length > 3 && after[1].role === 'user' && same(after.slice(1), before.slice(-(after.length - 1))));
    ok('nothing else is gone', c.rows.filter((r) => r.compacted).length === end.messages && end.messages + after.length - 1 === before.length);

    const sent = summaryRequest!.messages;
    ok('the summary request continues the turn’s own prompt', same(sent.slice(0, -1), prev!.messages.slice(0, sent.length - 1)) && same(summaryRequest!.tools, prev!.tools));
    ok('and covers exactly the replaced messages', sent.length - 2 === end.messages && String(sent.at(-1)!.content).includes('Do not call any tools'));

    let last = (await c.turn('next')).first;
    let stable = String(last.messages[1].content).includes('THE SUMMARY');
    for (let i = 0; i < 4; i++) {
      const t = await c.turn(`more ${i}`);
      stable &&= continues(last, t.first);
      last = t.first;
      const n = c.bodies.length;
      await compactAfterTurn({ chatId: c.id, agentId: 'a', basis: t.basis, reporter }, c.deps);
      stable &&= c.bodies.length === n;
    }
    ok('later turns build on the summary, with no further compaction', stable);
  }

  console.log('\n[3] What the summary call can do wrong');
  {
    const filled = async (id: string) => {
      const c = chat(id, 1);
      let t!: Awaited<ReturnType<typeof c.turn>>;
      for (let i = 0; i < 12; i++) t = await c.turn(`q${i} ${'word '.repeat(600)}`);
      const ends: AfterTurnOutcome[] = [];
      const compact = () => compactAfterTurn({
        chatId: id, agentId: 'a', basis: t.basis, reporter: { start: async () => {}, end: async (o) => void ends.push(o) },
      }, c.deps);
      return { c, ends, compact, from: c.bodies.length, history: JSON.stringify(c.live()) };
    };

    const a = await filled('fallback');
    a.c.respond.next = (b) => (b.tools ? { call: 'work' } : { text: 'SEPARATE' });
    const ran = a.c.toolRuns();
    await a.compact();
    ok('a tool call instead of a summary is never run, and a separate request follows',
      a.c.toolRuns() === ran && a.c.bodies.length === a.from + 2 && a.c.live()[0].content.includes('SEPARATE'));

    const b = await filled('broken');
    b.c.respond.next = () => ({ error: true });
    await b.compact();
    ok('when both fail, history is unchanged and the chat is told', JSON.stringify(b.c.live()) === b.history && b.ends.length === 1 && !b.ends[0].ok);
    const n = b.c.bodies.length;
    await b.compact();
    ok('the next turn doesn’t try again straight away', b.c.bodies.length === n);
    b.c.respond.next = () => ({ text: 'BY HAND' });
    ok('/compact still does', (await compactConversation({ chatId: 'broken', agentId: 'a', primary: b.c.model }, b.c.deps)).ok && b.c.live().length === 1);
    const again = await compactConversation({ chatId: 'broken', agentId: 'a', primary: b.c.model }, b.c.deps);
    ok('a lone summary is not summarised again', !again.ok && again.code === 'nothing');

    const d = await filled('cut-off');
    d.c.respond.next = () => ({ text: 'half a sum', finish: 'length' });
    await d.compact();
    ok('a cut-off summary is not used', JSON.stringify(d.c.live()) === d.history && !d.ends[0].ok);
  }

  console.log('\n[4] While it runs');
  {
    const slow = async (id: string, answer: string, ms: number) => {
      const c = chat(id, 1);
      for (let i = 0; i < 6; i++) await c.turn(`q${i} ${'word '.repeat(600)}`);
      c.respond.next = async () => { await sleep(ms); return { text: answer }; };
      return c;
    };
    const args = (c: { id: string; model: CompactionBasis['model'] }) => ({ chatId: c.id, agentId: 'a', primary: c.model, keepRecentTokens: 1_000 });

    const c = await slow('arrives', 'S', 60);
    const run = compactConversation(args(c), c.deps);
    await sleep(20);
    const second = await compactConversation(args(c), c.deps);
    const other = await slow('other-chat', 'S', 0);
    ok('a second one for the same chat is turned down', !second.ok && second.code === 'busy');
    ok('another chat is not held up', (await compactConversation(args(other), other.deps)).ok);
    c.add('user', 'sent meanwhile', 'late');
    ok('a message that arrives meanwhile is kept, last', (await run).ok && c.live().at(-1)!.content === 'sent meanwhile');
    const release = claimCompaction('arrives', 'a');
    ok('and the chat is free again', release !== undefined);
    release?.();

    const e = await slow('cleared', 'S', 40);
    const clearing = compactConversation(args(e), e.deps);
    await sleep(10);
    for (const r of e.rows) r.active = false;
    const cleared = await clearing;
    ok('/new meanwhile wins: no summary appears in the new conversation', !cleared.ok && cleared.code === 'stopped' && e.live().length === 0);

    const s = await slow('stopped', 'S', 5_000);
    const history = JSON.stringify(s.live());
    const t0 = Date.now();
    const stopping = compactConversation(args(s), s.deps);
    await sleep(20);
    ok('/cancel finds it', stopCompaction('stopped') && !stopCompaction('nobody'));
    const stopped = await stopping;
    ok('and ends it at once, history unchanged', !stopped.ok && stopped.code === 'stopped' && Date.now() - t0 < 1_000 && JSON.stringify(s.live()) === history);

    // As executeTurn queues it: the compaction belongs to the first message's place in the queue.
    const q = await slow('queue', 'S', 60);
    const order: string[] = [];
    void enqueueForTurn('queue', async () => {
      order.push('turn 1');
      await compactConversation(args(q), q.deps);
      order.push('compacted');
    }, 'user');
    const waiting = enqueueForTurn('queue', async () => void order.push('turn 2'), 'user');
    await sleep(20);
    await Promise.all([waiting, enqueueForTurn('queue', async () => void order.push('turn 3'), 'user')]);
    ok('messages sent before it ends run after it, in order', order.join() === 'turn 1,compacted,turn 2,turn 3');

    const w = await slow('web', 'S', 80);
    let compacted = false;
    const running = compactConversation(args(w), w.deps).then(() => { compacted = true; });
    await sleep(10);
    await loadTurnHistory('web', 'a').catch(() => {});
    ok('channels without that queue wait when they load the history', compacted);
    await running;
  }

  console.log('\n[5] Planning');
  {
    const r = (role: string, turnId: string | null, tokens = 100) => ({ role, turnId, tokens });
    const pairs = Array.from({ length: 10 }, (_, i) => [r('user', `t${i}`), r('assistant', `t${i}`)]).flat();
    ok('keeps whole turns within the budget', planHistoryCut(pairs, 500) === 16);
    ok('keeps the newest turn even when it is larger', planHistoryCut(pairs, 50) === 18);
    ok('0 keeps nothing', planHistoryCut(pairs, 0) === 20);
    ok('nothing older, nothing to do', planHistoryCut(pairs.slice(0, 2), 50) === 0 && planHistoryCut([], 50) === 0);
    const overlap = [r('user', 'x'), r('assistant', 'x'), r('user', 'a'), r('user', 's'), r('assistant', 's'), r('assistant', 'a')];
    ok('a turn overlapped by a scheduled run is not split', planHistoryCut(overlap, 250) === 2);

    ok('150k by default', triggerTokensFor(undefined, ['a/b']) === 150_000);
    ok('the lowest limit among the models applies, others don’t', triggerTokensFor({ modelTriggerTokens: { 'a/b': 90_000, 'c/d': 200_000, 'e/f': 20_000 } }, ['a/b', 'c/d']) === 90_000);

    const big = [{ role: 'assistant', content: [{ type: 'tool-call', toolCallId: '1', toolName: 't', input: {} }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: '1', toolName: 't', output: { type: 'text', value: 'x'.repeat(200_000) } }] }] as ModelMessage[];
    const next = nextPromptTokens({ firstStepTokens: 30_000, messages: [], reply: 'done', responseMessages: big });
    ok('a turn’s tool output counts as it will be replayed, not in full', next > 30_000 && next < 32_000);
    ok('without reported usage it is estimated', nextPromptTokens({ messages: [{ role: 'user', content: 'word '.repeat(1_000) }], reply: '' }) > 900);

    ok('the notice gives messages and sizes', compactionResultText({ ok: true, messages: 84, before: 151_200, after: 33_400 }).includes('84 older messages')
      && compactionResultText({ ok: true, messages: 84, before: 151_200, after: 33_400 }).includes('~151k → ~33k'));
  }

  console.log('\n[6] Wiring');
  {
    const read = (f: string) => fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');
    const message = read('lib/telegram/message.ts');
    const queued = message.slice(message.indexOf('await enqueueForTurn(key'));
    ok('Telegram compacts inside the queued task, after the turn', queued.indexOf('await runTurn(') > 0 && queued.indexOf('await runTurn(') < queued.indexOf('await compactAfterTurn(')
      && queued.indexOf('await compactAfterTurn(') < queued.indexOf("}, 'user')"));
    for (const f of ['lib/telegram/message.ts', 'lib/telegram/resume-turn.ts', 'app/api/chat/route.ts', 'lib/email/process-inbound.ts']) {
      const src = read(f);
      ok(`${f} loads the whole history and compacts`, src.includes('loadTurnHistory(chatId') && src.includes('compactAfterTurn({') && !src.includes('getConversationHistory('));
    }
    const executor = read('lib/agent/llm-executor.ts');
    ok('every answered turn reports what compaction needs', (executor.match(/compaction: compactionBasis\(resolved, result, final/g) ?? []).length === 3);
    ok('replayed tool results are left alone', executor.includes('{ replayed: replayedToolMessages }'));
  }

  fs.rmSync(WORKSPACE, { recursive: true, force: true });
  console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
