/**
 * Supervisors can wait on their background specialists, and specialists run
 * under a process-wide cap instead of their chat's lane (#103).
 *
 * Pure: fakes for the job table and the clock-free waits; files tsx can't load
 * are checked as source invariants.
 *
 *   pnpm test:supervisor-await
 */
import fs from 'node:fs';
import path from 'node:path';
import { createSlots } from '../src/lib/concurrency/specialist-slots';
import { awaitTurnJobs, STILL_RUNNING } from '../src/lib/agent/supervisor-await';
import type { DeliverableJob } from '../src/lib/agent/turn-deliveries';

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

const tick = () => new Promise<void>((r) => setImmediate(r));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A task the test finishes by hand, recording when it started. */
function gate(log: string[], name: string) {
  let release!: () => void;
  const done = new Promise<void>((r) => { release = r; });
  return {
    release: () => release(),
    task: async () => {
      log.push(`start ${name}`);
      await done;
      log.push(`end ${name}`);
      return name;
    },
  };
}

async function slotTests(): Promise<void> {
  console.log('\n[1] Specialist slots');

  {
    const slots = createSlots(() => undefined);
    const log: string[] = [];
    const a = gate(log, 'a'), b = gate(log, 'b'), c = gate(log, 'c');
    const runs = [slots.run(a.task), slots.run(b.task), slots.run(c.task)];
    await tick();
    ok('no cap: every task starts at once', log.join(',') === 'start a,start b,start c');
    a.release(); b.release(); c.release();
    ok('no cap: tasks resolve with their value', (await Promise.all(runs)).join('') === 'abc');
  }

  {
    const slots = createSlots(() => 1);
    const log: string[] = [];
    const a = gate(log, 'a'), b = gate(log, 'b'), c = gate(log, 'c');
    const runs = [slots.run(a.task), slots.run(b.task), slots.run(c.task)];
    await tick();
    ok('cap 1: only the first starts', log.join(',') === 'start a');
    ok('cap 1: the rest wait', slots.stats().running === 1 && slots.stats().waiting === 2);
    a.release();
    await tick(); await tick();
    ok('cap 1: the oldest waiter goes next', log.join(',') === 'start a,end a,start b');
    b.release();
    await tick(); await tick();
    c.release();
    await Promise.all(runs);
    ok('cap 1: in order, one at a time', log.join(',') === 'start a,end a,start b,end b,start c,end c');
    ok('cap 1: nothing left over', slots.stats().running === 0 && slots.stats().waiting === 0);
  }

  {
    const slots = createSlots(() => 2);
    const log: string[] = [];
    const a = gate(log, 'a'), b = gate(log, 'b'), c = gate(log, 'c');
    const runs = [slots.run(a.task), slots.run(b.task), slots.run(c.task)];
    await tick();
    ok('cap 2: two start', log.join(',') === 'start a,start b');
    b.release();
    await tick(); await tick();
    ok('cap 2: the third takes the freed slot', log.includes('start c'));
    a.release(); c.release();
    await Promise.all(runs);
  }

  {
    let cap = 1;
    const slots = createSlots(() => cap, 10);
    const log: string[] = [];
    const a = gate(log, 'a'), b = gate(log, 'b'), c = gate(log, 'c');
    const runs = [slots.run(a.task), slots.run(b.task), slots.run(c.task)];
    await tick();
    cap = 3;
    await sleep(40);
    ok('raising the cap starts the waiters without a release', log.join(',') === 'start a,start b,start c');
    a.release(); b.release(); c.release();
    await Promise.all(runs);
  }

  {
    const slots = createSlots(() => 1);
    const boom = slots.run(async () => { throw new Error('boom'); });
    const next = slots.run(async () => 'next');
    const error = await boom.then(() => '', (e: Error) => e.message);
    ok('a failing task rejects with its error', error === 'boom');
    ok('and releases its slot', (await next) === 'next' && slots.stats().running === 0);
  }

  console.log('\n[2] Background specialists use the slots, not the chat lane (source)');
  {
    const task = read('src/lib/telegram/scheduled-task.ts');
    ok('a specialist run takes a slot', /if \(specialistId\) \{[\s\S]{0,700}void specialistSlots\(\)\.run\(async \(\) => \{/.test(task));
    ok('it re-checks the job before running', /const job = await getJobById\(specialistId\)[\s\S]{0,200}job\.status !== 'pending' && job\.status !== 'running'/.test(task));
    ok('other runs keep the chat lane', task.includes('enqueueForChat(chatId, runTask);'));
    ok('enqueueForChat is no longer used for specialists', (task.match(/enqueueForChat\(/g) ?? []).length === 1);

    const scheduler = read('src/lib/scheduler/index.ts');
    ok('the pg-boss worker no longer reads the cap', !scheduler.includes('maxConcurrentSpecialists ??'));
    ok('a value of 1 is no longer raised to 2', !scheduler.includes('Math.max(2,'));

    const schema = read('src/lib/config/schema.ts');
    ok('the setting is documented as process-wide, no cap by default', schema.includes("maxConcurrentSpecialists: z.number().int().min(1).max(20).optional().describe('Process-wide cap"));
  }
}

type Waiter = Parameters<typeof awaitTurnJobs>[0]['waitForJobs'];

const job = (id: string, status: string, extra: Partial<DeliverableJob> = {}): DeliverableJob => ({
  id, status, taskDescription: `Task ${id}`, result: null, errorMessage: null, ...extra,
});

/** A wait that resolves the given jobs immediately and leaves the rest unresolved. */
function instantWait(rows: Record<string, DeliverableJob>): { wait: Waiter; calls: Array<{ ids: string[]; ms: number }> } {
  const calls: Array<{ ids: string[]; ms: number }> = [];
  return {
    calls,
    wait: async (ids, ms) => {
      calls.push({ ids, ms });
      return new Map(ids.filter((id) => rows[id]).map((id) => [id, rows[id]]));
    },
  };
}

/** A wait that only ends through its stop probe or abort signal, like the real one at a cancel. */
const blockingWait: Waiter = (_ids, _ms, opts) => new Promise((resolve) => {
  let t: ReturnType<typeof setInterval> | undefined;
  const done = () => {
    if (t) clearInterval(t);
    resolve(new Map());
  };
  if (opts.signal?.aborted) return done();
  opts.signal?.addEventListener('abort', done, { once: true });
  t = setInterval(() => { if (opts.shouldStop?.()) done(); }, 5);
});

const parse = (out: string) => JSON.parse(out.slice(out.indexOf('['), out.lastIndexOf(']') + 1)) as Array<{ id: string; status: string; result: string }>;

async function awaitTests(): Promise<void> {
  console.log('\n[3] await_specialists for a supervisor');

  {
    const turnJobIds = new Set(['j1', 'j2']);
    const { wait, calls } = instantWait({
      j1: job('j1', 'completed', { result: 'body\n\n## Result\nthe finding' }),
      j2: job('j2', 'failed', { errorMessage: 'model unavailable' }),
    });
    const out = await awaitTurnJobs({
      jobIds: ['j1', 'j2'], spawnedThisTurn: new Set(['j1', 'j2']), turnJobIds,
      timeoutMs: 1234, waitForJobs: wait, resultCap: 3000, nudge: '\nNUDGE',
    });
    const rows = parse(out);
    ok('finished jobs are returned', rows[0].status === 'completed' && rows[0].result.includes('the finding'));
    ok('a failed job returns its error', rows[1].status === 'failed' && rows[1].result === 'model unavailable');
    ok('returned jobs leave the turn set: no notice, no synthesis', turnJobIds.size === 0);
    ok('no "Still running" when everything finished', !out.startsWith(STILL_RUNNING));
    ok('the memory nudge follows a completed result', out.endsWith('\nNUDGE'));
    ok('the wait gets the timeout', calls[0].ms === 1234);
  }

  {
    const turnJobIds = new Set(['mine']);
    const { wait, calls } = instantWait({});
    const out = await awaitTurnJobs({
      jobIds: ['other-turn', 'delivered'], spawnedThisTurn: new Set(['mine', 'delivered']), turnJobIds,
      timeoutMs: 1000, waitForJobs: wait, resultCap: 3000,
    });
    const rows = parse(out);
    ok('an id from another turn is invalid', rows[0].status === 'invalid');
    ok('an id already delivered in this turn says so', rows[1].status === 'already_delivered');
    ok('neither is waited on', calls.length === 0);
    ok('the owed job is untouched', turnJobIds.has('mine'));
  }

  {
    const turnJobIds = new Set(['slow', 'fast']);
    const { wait } = instantWait({ fast: job('fast', 'completed', { result: 'quick' }) });
    const out = await awaitTurnJobs({
      jobIds: ['slow', 'fast'], spawnedThisTurn: new Set(['slow', 'fast']), turnJobIds,
      timeoutMs: 10, waitForJobs: wait, resultCap: 3000,
    });
    ok('a timeout starts with the polling prefix', out.startsWith(`${STILL_RUNNING}: 1 specialist(s)`));
    ok('it says the wait timed out and names the job', out.includes('the wait timed out') && out.includes('(slow)'));
    ok('it says not to do the work', out.includes('do not do their work yourself'));
    ok('the unfinished job stays owed', turnJobIds.has('slow'));
    ok('the finished one is consumed', !turnJobIds.has('fast'));
    ok('rows keep the order asked', parse(out).map((r) => r.id).join(',') === 'slow,fast');
  }

  {
    let stop = false;
    const turnJobIds = new Set(['j']);
    const started = Date.now();
    const pendingOut = awaitTurnJobs({
      jobIds: ['j'], spawnedThisTurn: new Set(['j']), turnJobIds,
      timeoutMs: 60_000, waitForJobs: blockingWait, shouldStop: () => stop, resultCap: 3000,
    });
    setTimeout(() => { stop = true; }, 20);
    const out = await pendingOut;
    ok('a graceful cancel ends the wait promptly', Date.now() - started < 1000);
    ok('and says the turn was asked to stop', out.includes('the turn was asked to stop'));
    ok('the job stays owed', turnJobIds.has('j'));
  }

  {
    const controller = new AbortController();
    const started = Date.now();
    const pendingOut = awaitTurnJobs({
      jobIds: ['j'], spawnedThisTurn: new Set(['j']), turnJobIds: new Set(['j']),
      timeoutMs: 60_000, waitForJobs: blockingWait, signal: controller.signal, resultCap: 3000,
    });
    setTimeout(() => controller.abort(), 20);
    const out = await pendingOut;
    ok('a force cancel ends the wait promptly', Date.now() - started < 1000 && out.startsWith(STILL_RUNNING));
  }

  {
    const long = 'x'.repeat(5000) + '\n\n## Result\nkeep me';
    const { wait } = instantWait({ j: job('j', 'completed', { result: long }) });
    const out = await awaitTurnJobs({
      jobIds: ['j', 'j'], spawnedThisTurn: new Set(['j']), turnJobIds: new Set(['j']),
      timeoutMs: 1000, waitForJobs: wait, resultCap: 100,
    });
    const rows = parse(out);
    ok('a repeated id is answered once', rows.length === 1);
    ok('the result is capped, keeping its "## Result"', rows[0].result.length < 300 && rows[0].result.endsWith('## Result\nkeep me'));
  }

  console.log('\n[4] Wiring (source)');
  {
    const spec = read('src/lib/agent/specialist.ts');
    ok('a supervisor with a turn job set gets await_specialists',
      spec.includes('return { spawn_specialist, await_specialists: createSupervisorAwait(turnJobIds, spawnedHere, parentSessionId) };'));
    ok('without a job set it still only spawns', /if \(!turnJobIds\) return \{ spawn_specialist \};/.test(spec));
    ok('pg-boss spawns are recorded as spawned here', /turnJobIds\?\.add\(specialistId\);\n\s*spawnedHere\.add\(specialistId\);/.test(spec));
    ok('a graceful cancel is wired to the wait', spec.includes('shouldStop: chatId ? () => !!turnCancellation.requested(chatId) : undefined'));
    ok('a force cancel is wired to the wait', spec.includes('signal: options?.abortSignal'));
    ok('the wait is capped by llm.supervisorAwaitMaxMs, default 10 min',
      spec.includes('llm?.supervisorAwaitMaxMs ?? DEFAULT_SUPERVISOR_AWAIT_MAX_MS') && spec.includes('DEFAULT_SUPERVISOR_AWAIT_MAX_MS = 600_000'));
    ok('timeout_seconds can only shorten it', spec.includes('Math.min(input.timeout_seconds * 1000, maxMs)'));

    const scheduler = read('src/lib/scheduler/index.ts');
    ok('waitForJobs ends on abort', scheduler.includes("opts.signal?.addEventListener('abort', finish, { once: true });"));
    ok('waitForJobs polls the stop probe', /setInterval\(\(\) => \{ if \(opts\.shouldStop!\(\)\) finish\(\); \}, 500\)/.test(scheduler));
    ok('waitForJobs counts timed_out as finished', scheduler.includes("job.status === 'timed_out'"));
    ok('a late LISTEN is released', scheduler.includes('if (settled) sub.unlisten().catch(() => {});'));

    ok('the loop breaker treats a timed-out wait as a poll', read('src/lib/tools/loop-breaker.ts').includes("await_specialists: 'Still running',"));
    ok('the config schema has supervisorAwaitMaxMs', read('src/lib/config/schema.ts').includes('supervisorAwaitMaxMs: z.number().int().min(10_000).max(3_600_000)'));
    ok('the supervisor prompt says when to wait', read('src/lib/agent/llm-executor.ts').includes('call await_specialists with its job ID instead'));
  }
}

async function main(): Promise<void> {
  await slotTests();
  await awaitTests();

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
