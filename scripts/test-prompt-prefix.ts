/**
 * Within a turn, every step sends the previous step's prompt unchanged plus new
 * messages (#107). Model servers cache a prompt by its prefix, so one rewritten
 * message costs reprocessing everything after it.
 *
 * Part of this drives the real AI SDK loop and provider adapters against a fake
 * `fetch`, and compares the request bodies, so a change made by middleware or an
 * adapter shows up too. No network, no database.
 *
 * Run with: pnpm test:prompt-prefix
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateText, stepCountIs, tool } from 'ai';
import type { LanguageModel, ModelMessage, ToolSet } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { z } from 'zod';
import { CLOCK_NOTE_MS, openTurnState, withTurnState } from '../src/lib/agent/volatile-system';
import { createTurnNotes, type NoteSource } from '../src/lib/agent/turn-notes';
import { createTurnDeliveries, type DeliverableJob } from '../src/lib/agent/turn-deliveries';
import { planCompaction, wrapModelWithToolCompression } from '../src/lib/agent/middleware';
import { createDeferredToolControls, formatDeferredToolFamilyDirectory, initialActiveTools } from '../src/lib/tools/deferred';
import { todoManager } from '../src/lib/agent/todo-manager';
import { configManager } from '../src/lib/config/config-manager';

const WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-prefix-'));
process.env.AGENT_WORKSPACE = WORKSPACE;
const cfg = configManager.get();
cfg.tools = { ...(cfg.tools ?? {}), agentWorkspace: WORKSPACE };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failed = 0;
function ok(label: string, condition: boolean): void {
  if (condition) {
    console.log(`  ✓ ${label}`);
    return;
  }
  failed += 1;
  console.error(`  ✗ ${label}`);
}

/** Index of the first message of `prev` that `next` changed, or -1 when `next` only adds. */
function firstChange(prev: readonly unknown[], next: readonly unknown[]): number {
  return prev.findIndex((m, i) => JSON.stringify(m) !== JSON.stringify(next[i]));
}
const onlyAdds = (prompts: readonly (readonly unknown[])[]) =>
  prompts.every((p, i) => i === 0 || (p.length > prompts[i - 1].length && firstChange(prompts[i - 1], p) === -1));

const setTodos = (scope: string, ...items: string[]) =>
  todoManager.save(scope, { goal: 'G', todos: items.map((text, i) => ({ id: `${i}aaaaaaa-0000`, text, done: text.startsWith('x') })) });

const step = (n: number): ModelMessage[] => [
  { role: 'assistant', content: [{ type: 'tool-call', toolCallId: `c${n}`, toolName: 't', input: {} }] },
  { role: 'tool', content: [{ type: 'tool-result', toolCallId: `c${n}`, toolName: 't', output: { type: 'text', value: `r${n}` } }] },
];
/** No user message may land between a tool call and its result. */
const pairsIntact = (messages: readonly ModelMessage[]) =>
  messages.every((m, i) => m.role !== 'tool' || messages[i - 1]?.role === 'assistant');

async function main(): Promise<void> {
  console.log('\n[1] Clock, todo, job and delivery changes only add messages');
  {
    const CHAT = 'chat-1';
    let now = Date.parse('2026-01-01T10:00:00Z');
    setTodos(CHAT, 'first');
    // A specialist scope keeps the database out of it: no job list is read.
    const state = await openTurnState('any', { specialistId: CHAT }, () => now);
    const jobs = new Map<string, DeliverableJob>();
    const deliveries = createTurnDeliveries(new Set(['j1']), {
      fetchJobs: async (ids) => ids.flatMap((id) => jobs.get(id) ?? []),
    });
    const notes = createTurnNotes([deliveries, state.notes()]);
    const list: ModelMessage[] = [{ role: 'system', content: 'S' }, ...withTurnState([{ role: 'user', content: 'go' }], state.block)];
    const prompts: ModelMessage[][] = [];
    const next = async (n: number) => {
      if (n > 1) list.push(...step(n - 1));
      prompts.push((await notes.apply([...list])) ?? [...list]);
      return prompts.at(-1)!;
    };

    await next(1);
    now += 60_000;
    ok('a new minute alone adds no note', (await next(2)).length === 4);
    setTodos(CHAT, 'x first', 'second');
    ok('a todo change adds one note', (await next(3)).length === 7);
    jobs.set('j1', { id: 'j1', status: 'completed', taskDescription: 'T', result: 'finding', errorMessage: null });
    setTodos(CHAT, 'x first', 'x second');
    const both = await next(4);
    ok('a delivery and a todo change add two, the state last',
      String(both.at(-2)?.content).includes('finding') && String(both.at(-1)?.content).includes('[x] x second'));
    now += CLOCK_NOTE_MS;
    ok('the clock is reported again after ten minutes', String((await next(5)).at(-1)?.content).includes('## Current date & time'));
    await next(6);
    ok('every step only adds to the one before', onlyAdds(prompts));
    ok('tool calls stay next to their results', prompts.every(pairsIntact));
    ok('the state never says "ago"', !JSON.stringify(prompts).includes(' ago'));
  }

  console.log('\n[2] A turn that restarts on a fallback model');
  {
    const CHAT = 'chat-2';
    setTodos(CHAT, 'first');
    const state = await openTurnState('any', { specialistId: CHAT });
    let said = false;
    const once: NoteSource = { next: async () => (said ? undefined : ((said = true), 'RESULT')) };
    const notes = createTurnNotes([once, state.notes()]);
    const start: ModelMessage[] = [{ role: 'user', content: 'go' }];
    setTodos(CHAT, 'x first');
    await notes.apply([...start, ...step(1)]);
    setTodos(CHAT, 'x first', 'second');
    await notes.apply([...start, ...step(1), ...step(2)]);

    const a = (await notes.apply(start))!;
    ok('what is said only once is kept', a.filter((m) => m.content === 'RESULT').length === 1);
    ok('the state is given once, as it is now', a.length === 3 && String(a[2].content).includes('second'));
    const b = (await notes.apply([...start, ...step(1)]))!;
    const c = (await notes.apply([...start, ...step(1), ...step(2)]))!;
    ok('the new attempt only adds too', onlyAdds([a, b, c]));
    ok('tool calls stay next to their results', [a, b, c].every(pairsIntact));
  }

  console.log('\n[3] Compaction is rare, and never undone');
  {
    const limits = { window: 3, maxChars: 8_000, headChars: 2_000, compactChars: 32_000 };
    const sizes = Array.from({ length: 30 }, (_, i) => [i % 5 === 0 ? 500 : 20_000]);
    const counts = sizes.map((_, i) => planCompaction(sizes.slice(0, i + 1), limits).count);
    const changes = counts.filter((n, i) => i > 0 && n !== counts[i - 1]).length;
    ok('30 results cause few compactions', changes >= 2 && changes <= 4);
    ok('the compacted part only grows', counts.every((n, i) => i === 0 || n >= counts[i - 1]));
    ok('the window is never compacted', counts.every((n, i) => n <= Math.max(0, i + 1 - 3)));
    const hit = sizes.map((_, i) => planCompaction(sizes.slice(0, i + 1), limits)).filter((p) => p.freed !== undefined);
    ok('each one frees at least the threshold', hit.length === changes && hit.every((p) => p.freed! >= 32_000));
    ok('small results never trigger one', planCompaction(Array.from({ length: 50 }, () => [1_000]), limits).count === 0);
    const eager = sizes.map((_, i) => planCompaction(sizes.slice(0, i + 1), { ...limits, compactChars: 0 }).count);
    ok('0 compacts each result as it leaves the window', eager.every((n, i) => n === Math.max(0, i + 1 - 3)));
    ok('/compact asks for that', fs.readFileSync(path.join(ROOT, 'src/lib/agent/compactor.ts'), 'utf8').includes('{ compactChars: 0 }'));
  }

  console.log('\n[4] The request bodies real adapters send');
  {
    const STEPS = 16;
    type Body = { messages: unknown[]; tools?: unknown };
    /** Runs a whole turn: the model calls `work` at every step, whose result is large, and the todos change now and then. */
    const runTurn = async (scope: string, make: (f: typeof fetch) => LanguageModel, reply: (n: number) => unknown): Promise<Record<string, unknown>[]> => {
      setTodos(scope, 'first');
      const bodies: Record<string, unknown>[] = [];
      const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify(reply(bodies.length)), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;
      const state = await openTurnState('any', { specialistId: scope });
      const notes = createTurnNotes([state.notes()]);
      let calls = 0;
      const tools: ToolSet = {
        work: tool({
          inputSchema: z.object({}),
          execute: async () => {
            calls += 1;
            if (calls % 4 === 0) setTodos(scope, 'x first', `item ${calls}`);
            return `result ${calls} `.repeat(1_000);
          },
        }),
      };
      await generateText({
        model: wrapModelWithToolCompression(make(fakeFetch), scope),
        messages: [{ role: 'system', content: 'S' }, ...withTurnState([{ role: 'user', content: 'go' }], state.block)],
        tools,
        stopWhen: stepCountIs(STEPS),
        maxRetries: 0,
        prepareStep: async ({ messages }) => {
          const withNotes = await notes.apply(messages);
          return withNotes ? { messages: withNotes } : {};
        },
      });
      return bodies;
    };

    const llama = (await runTurn(
      'llama',
      (f) => createOpenAICompatible({ name: 'llama', baseURL: 'http://fake/v1', fetch: f })('m'),
      (n) => ({
        id: 'x', created: 0, model: 'm',
        choices: [{
          index: 0, finish_reason: 'tool_calls',
          message: { role: 'assistant', content: null, reasoning_content: `thinking ${n}`, tool_calls: [{ id: `c${n}`, type: 'function', function: { name: 'work', arguments: '{}' } }] },
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    )) as Body[];
    ok(`all ${STEPS} steps were sent`, llama.length === STEPS);
    const changed = llama.map((b, i) => (i === 0 ? -1 : firstChange(llama[i - 1].messages, b.messages))).filter((n) => n !== -1);
    ok('messages change only in compactions, which are rare', changed.length >= 1 && changed.length <= 3);
    ok('tool definitions never change', llama.every((b) => JSON.stringify(b.tools) === JSON.stringify(llama[0].tools)));
    const text = JSON.stringify(llama.at(-1));
    ok('reasoning is sent back for every step, old ones included',
      Array.from({ length: STEPS - 1 }, (_, i) => `"thinking ${i + 1}"`).every((t) => text.includes(t)));
    ok('the state notes are in the request', text.includes('replaces every earlier state note'));

    const claude = await runTurn(
      'claude',
      (f) => createAnthropic({ apiKey: 'fake', fetch: f })('m'),
      (n) => ({
        type: 'message', id: 'x', model: 'm', role: 'assistant', stop_reason: 'tool_use', stop_sequence: null,
        content: [{ type: 'tool_use', id: `c${n}`, name: 'work', input: {} }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );
    ok('the Anthropic adapter accepts the notes', claude.length === STEPS && JSON.stringify(claude.at(-1)).includes('replaces every earlier state note'));

    const gemini = await runTurn(
      'gemini',
      (f) => createGoogleGenerativeAI({ apiKey: 'fake', fetch: f })('m'),
      () => ({
        candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'work', args: {} } }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      }),
    );
    ok('the Google adapter accepts the notes', gemini.length === STEPS && JSON.stringify(gemini.at(-1)).includes('replaces every earlier state note'));
  }

  console.log('\n[5] The system prompt is fixed for the turn');
  {
    const src = fs.readFileSync(path.join(ROOT, 'src/lib/agent/llm-executor.ts'), 'utf8');
    ok('the state goes with the user message', src.includes('...withTurnState(mappedMessages, turnState.block),'));
    ok('the tool family directory is part of the stable prompt', /const baseStableSystem = deferredFamilyDirectory\s*\? `\$\{baseSystem\}/.test(src));
    ok('it is computed once, so load_tools cannot change it', (src.match(/formatDeferredToolFamilyDirectory\(/g) ?? []).length === 1);

    // Why it must not be recomputed: loading a tool does change what it would say.
    const all: ToolSet = {
      read_file: tool({ description: 'Read.', inputSchema: z.object({}) }),
      web_search: tool({ description: 'Search.', inputSchema: z.object({}) }),
    };
    const active = initialActiveTools(all);
    const directory = formatDeferredToolFamilyDirectory(all, active);
    const load = createDeferredToolControls(all, active).load_tools.execute as unknown as (i: unknown, o: unknown) => Promise<string>;
    await load({ names: ['web_search'] }, {});
    ok('(recomputing it after load_tools would)', directory !== '' && formatDeferredToolFamilyDirectory(all, active) !== directory);
  }

  fs.rmSync(WORKSPACE, { recursive: true, force: true });

  if (failed > 0) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll checks passed');
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
