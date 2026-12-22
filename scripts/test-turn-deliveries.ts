/**
 * Background specialist results reach the turn that spawned them, once (#101).
 *
 * Pure: the job table is a fake, and the executor (which tsx can't load) is
 * checked as source invariants.
 *
 *   pnpm test:turn-deliveries
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ModelMessage } from 'ai';
import { createTurnNotes } from '../src/lib/agent/turn-notes';
import {
  createTurnDeliveries,
  renderDeliveryNotice,
  truncateSpecialistResult,
  type DeliverableJob,
} from '../src/lib/agent/turn-deliveries';
import { NO_REPLY, isNoReply } from '../src/lib/agent/no-reply';
import { buildSynthesisPrompt } from '../src/lib/agent/synthesis-prompt';

const ROOT = path.resolve(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let failed = 0;
function ok(label: string, condition: boolean): void {
  if (condition) {
    console.log(`  ✓ ${label}`);
    return;
  }
  failed += 1;
  console.error(`  ✗ ${label}`);
}

/** A jobs table the test controls. */
function fakeJobs() {
  const rows = new Map<string, DeliverableJob>();
  let reads = 0;
  const lastRead: string[][] = [];
  return {
    rows,
    get reads() { return reads; },
    lastRead,
    set(id: string, status: string, extra: Partial<DeliverableJob> = {}) {
      rows.set(id, {
        id,
        status,
        taskDescription: `Task ${id}\nmore detail`,
        result: null,
        errorMessage: null,
        createdAt: new Date(Number(id.replace(/\D/g, '')) || 0),
        ...extra,
      });
    },
    fetchJobs: async (ids: readonly string[]) => {
      reads += 1;
      lastRead.push([...ids]);
      return ids.map((id) => rows.get(id)).filter((r): r is DeliverableJob => !!r);
    },
  };
}

/** Deliveries as the executor uses them: a source of the turn's notes. */
function turnWith(...args: Parameters<typeof createTurnDeliveries>) {
  const deliveries = createTurnDeliveries(...args);
  return { delivered: deliveries.delivered, apply: createTurnNotes([deliveries]).apply };
}

const SYSTEM: ModelMessage = { role: 'system', content: 'STABLE' };
const USER: ModelMessage = { role: 'user', content: 'investigate this' };
const step = (n: number): ModelMessage[] => [
  { role: 'assistant', content: `step ${n}` },
  { role: 'tool', content: [] },
];

async function main(): Promise<void> {
  console.log('\n[1] A job that finishes mid-turn is delivered at the next step, once');
  {
    const jobs = fakeJobs();
    const turnJobIds = new Set(['job1']);
    const deliveries = turnWith(turnJobIds, { fetchJobs: jobs.fetchJobs });

    jobs.set('job1', 'running');
    const first = [SYSTEM, USER];
    ok('nothing to deliver while the job runs', (await deliveries.apply(first)) === undefined);

    jobs.set('job1', 'completed', { result: 'the finding\n\n## Result\nsummary + /tmp/report.md' });
    const second = [SYSTEM, USER, ...step(1)];
    const out2 = await deliveries.apply(second);
    ok('the next step gets a rewritten list', out2 !== undefined);
    ok('the notice is appended after the step results', out2?.length === second.length + 1 && out2[4].role === 'user');
    const notice = String(out2?.[4].content ?? '');
    ok('the notice carries the result', notice.includes('the finding') && notice.includes('/tmp/report.md'));
    ok('the notice names the task by its first line', notice.includes('### Task job1') && !notice.includes('more detail'));
    ok('the notice says it is not from the user', notice.includes('not written by the user'));
    ok('the notice says not to redo the work', notice.includes('do not redo the work'));
    ok('the caller array is not mutated', second.length === 4);
    ok('the job is recorded as delivered', deliveries.delivered.has('job1'));
    ok('the job leaves the turn set, so no synthesis includes it', !turnJobIds.has('job1'));

    // The SDK rebuilds each step from the initial messages plus the responses,
    // so the notice has to be put back at the same place on every later step.
    const third = [SYSTEM, USER, ...step(1), ...step(2)];
    const out3 = await deliveries.apply(third);
    ok('a later step still gets the notice', out3 !== undefined && out3.length === third.length + 1);
    ok('at the place it first went, before the later step', out3?.[4].role === 'user' && out3?.[5] === third[4]);
    ok('it is delivered once, not again', out3?.filter((m) => m.role === 'user' && String(m.content).includes('Background specialist result')).length === 1);
    ok('a delivered job is not read again', jobs.reads === 2);
  }

  console.log('\n[2] Several jobs, finishing at different steps');
  {
    const jobs = fakeJobs();
    const turnJobIds = new Set(['job1', 'job2', 'job3']);
    const deliveries = turnWith(turnJobIds, { fetchJobs: jobs.fetchJobs });
    jobs.set('job1', 'running');
    jobs.set('job2', 'completed', { result: 'second result' });
    jobs.set('job3', 'running');

    const a = [SYSTEM, USER, ...step(1)];
    const outA = await deliveries.apply(a);
    ok('the finished one is delivered', String(outA?.[4].content).includes('second result'));
    ok('the running ones stay in the turn set', turnJobIds.has('job1') && turnJobIds.has('job3') && !turnJobIds.has('job2'));
    ok('only waiting jobs are read', jobs.lastRead.at(-1)?.join(',') === 'job1,job2,job3');

    jobs.set('job1', 'failed', { errorMessage: 'boom: model unavailable' });
    const b = [SYSTEM, USER, ...step(1), ...step(2)];
    const outB = await deliveries.apply(b);
    ok('the next read skips the delivered job', jobs.lastRead.at(-1)?.join(',') === 'job1,job3');
    ok('both notices are present, each at its own place', outB?.length === b.length + 2
      && String(outB?.[4].content).includes('second result')
      && String(outB?.[7].content).includes('boom: model unavailable'));
    ok('a failed job is marked with its status', String(outB?.[7].content).includes('[failed]'));
    ok('job3 is still owed to synthesis', [...turnJobIds].join(',') === 'job3');
  }

  console.log('\n[3] Jobs finishing together share one notice, oldest first');
  {
    const jobs = fakeJobs();
    const turnJobIds = new Set(['job2', 'job1']);
    const deliveries = turnWith(turnJobIds, { fetchJobs: jobs.fetchJobs });
    jobs.set('job1', 'completed', { result: 'one' });
    jobs.set('job2', 'max_steps_reached', { result: 'two (partial)' });
    const out = await deliveries.apply([SYSTEM, USER, ...step(1)]);
    const text = String(out?.[4].content ?? '');
    ok('one notice for both', out?.length === 5);
    ok('in spawn order', text.indexOf('### Task job1') < text.indexOf('### Task job2'));
    ok('a step-limited job still delivers its partial result', text.includes('two (partial)') && text.includes('[max_steps_reached]'));
    ok('the turn set is empty', turnJobIds.size === 0);
  }

  console.log('\n[4] Nothing spawned, or the lookup fails');
  {
    const jobs = fakeJobs();
    const deliveries = turnWith(new Set(), { fetchJobs: jobs.fetchJobs });
    ok('no jobs: the list is left alone', (await deliveries.apply([SYSTEM, USER])) === undefined);
    ok('no jobs: the table is not read', jobs.reads === 0);

    const set = new Set(['job1']);
    const broken = turnWith(set, { fetchJobs: async () => { throw new Error('db down'); } });
    const origError = console.error;
    console.error = () => {};
    const out = await broken.apply([SYSTEM, USER]);
    console.error = origError;
    ok('a failed lookup leaves the list alone', out === undefined);
    ok('and keeps the job owed', set.has('job1'));
  }

  console.log('\n[5] Result truncation keeps the "## Result" section');
  {
    const long = 'x'.repeat(5000) + '\n\n## Result\nkeep me';
    const cut = truncateSpecialistResult(long, 100);
    ok('the body is cut', cut.length < 300 && cut.includes('...[truncated]'));
    ok('the result section is kept', cut.endsWith('## Result\nkeep me'));
    const notice = renderDeliveryNotice([{ id: 'j', status: 'completed', taskDescription: 'T', result: long, errorMessage: null }], 100);
    ok('the notice applies the cap', notice.length < 1000 && notice.includes('keep me'));
  }

  console.log('\n[6] The executor wires it in (source)');
  {
    const src = read('src/lib/agent/llm-executor.ts');
    ok('deliveries are notes of the turn, ahead of its state',
      src.includes('createTurnNotes([...(deliveries ? [deliveries] : []), turnState.notes()])'));
    ok('the main prepareStep applies the notes', /prepareStep: async \(\{ messages \}[\s\S]{0,200}turnNotes\.apply\(messages\)/.test(src));
    ok('only supervisor turns get deliveries', /const deliveries = turnJobIds && !specialistId\s*\? createTurnDeliveries\(turnJobIds/.test(src));
    ok('the supervisor prompt says not to redo delegated work', src.includes('do not also do it yourself'));
  }

  console.log('\n[7] Synthesis is dispatched only after the reply is stored (source)');
  {
    const executor = read('src/lib/agent/llm-executor.ts');
    ok('the executor no longer registers the batch itself', !executor.includes('registerSpecialistBatch'));

    // Each channel: the reply write is awaited, and the dispatch comes after it,
    // in a finally so error exits still hand the jobs over.
    const channels: Array<[string, RegExp]> = [
      ['telegram', /await addMessage\(chatId, threadId, messageId, 'assistant'[\s\S]*\} finally \{[\s\S]*await dispatchTurnSpecialists\(\{ chatId, agentId: activeAgent, turnJobIds/],
      ['web', /await addMessage\(chatId, threadId, 0, 'assistant'[\s\S]*\} finally \{\n\s*await dispatchJobs\?\.\(\);/],
      ['email', /await addMessage\(chatId, threadId, 0, 'assistant'[\s\S]*\} finally \{\n\s*await dispatchTurnSpecialists\(/],
      ['embed', /await addMessage\(\n\s*chatId,\n\s*threadId,\n\s*0,\n\s*'assistant'[\s\S]*\} finally \{\n\s*await dispatchTurnSpecialists\(/],
      ['resumed turn', /await addMessage\(\n\s*chatId,\n\s*threadId,\n\s*messageId,\n\s*'assistant'[\s\S]*\} finally \{\n\s*await dispatchTurnSpecialists\(/],
    ];
    const files: Record<string, string> = {
      telegram: 'src/lib/telegram/message.ts',
      web: 'src/app/api/chat/route.ts',
      email: 'src/lib/email/process-inbound.ts',
      embed: 'src/lib/embed/process-message.ts',
      'resumed turn': 'src/lib/telegram/resume-turn.ts',
    };
    for (const [name, pattern] of channels) {
      ok(`${name}: dispatch follows the awaited reply write`, pattern.test(read(files[name])));
    }
    const web = read(files.web);
    ok('web: the dispatch closure is built from the turn set', /dispatchJobs = \(\) => dispatchTurnSpecialists\(\{ chatId, agentId: turnAgentId, turnJobIds/.test(web));
    const resumed = read(files['resumed turn']);
    ok('resumed turn: spawned jobs are collected', resumed.includes('createSpecialistTools(0, allTools, chatId, agentId, undefined, turnJobIds,'));
    ok('resumed turn: the executor gets the set', /\n\s*turnJobIds,\n\s*turnId,\n\s*userInitiated: true,\n\s*resumeMessages,/.test(resumed));
  }

  console.log('\n[8] Synthesis is bounded and may stay silent');
  {
    ok('the bare sentinel is silent', isNoReply(NO_REPLY));
    ok('wrapping models add is tolerated', isNoReply('  `NO_REPLY`  ') && isNoReply('**NO_REPLY**') && isNoReply('NO_REPLY.\n'));
    ok('a reply that says more is a real reply', !isNoReply('NO_REPLY, but one more thing: the score changed'));
    ok('lower case is a real reply', !isNoReply('no_reply'));
    ok('empty is not the sentinel', !isNoReply('') && !isNoReply(undefined));

    const prompt = buildSynthesisPrompt({
      originalRequest: 'did we detect the cheating?',
      members: [{ id: 'job1', status: 'completed', taskDescription: 'Investigate gaps\ncontext', result: 'finding', errorMessage: null }],
      todoSection: '\n\nTODO SECTION',
      maxSteps: 7,
    });
    ok('the prompt carries the request and the result', prompt.includes('did we detect the cheating?') && prompt.includes('finding'));
    ok('it points at the earlier reply', prompt.includes('latest assistant message'));
    ok('it offers the sentinel', prompt.includes(`reply with exactly ${NO_REPLY} and nothing else`));
    ok('it asks for only what is new', prompt.includes('only what is new or corrected'));
    ok('it says not to redo the investigation', prompt.includes('do not redo the investigation'));
    ok('it states the step budget', prompt.includes('at most 7 steps'));
    ok('the todo section is kept, at the end', prompt.endsWith('TODO SECTION'));

    const batch = read('src/lib/agent/specialist-batch.ts');
    ok('dispatch uses the prompt builder', batch.includes('buildSynthesisPrompt({ originalRequest: batch.originalRequest, members, todoSection, maxSteps })'));
    ok('dispatch passes the step cap', /synthesis: true,[\s\S]{0,200}maxSteps,\n/.test(batch));
    ok('the cap defaults to 10', batch.includes('DEFAULT_SYNTHESIS_MAX_STEPS = 10') && batch.includes('llm?.synthesisMaxSteps ?? DEFAULT_SYNTHESIS_MAX_STEPS'));
    ok('the config schema has the key', read('src/lib/config/schema.ts').includes('synthesisMaxSteps: z.number().int().min(1).max(200)'));

    const task = read('src/lib/telegram/scheduled-task.ts');
    ok('a silent synthesis turn skips the post', /if \(isSynthesisTurn && isNoReply\(replyText\)\) \{[\s\S]{0,400}\} else \{\n\s*await sendToChat\(chatId, isHeartbeat/.test(task));
    ok('the run is still stored in history', /\/\/ Persist result to conversation history\.[\s\S]{0,300}addMessage\(chatId, threadId, 0, 'assistant', replyText/.test(task));
  }

  if (failed > 0) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
