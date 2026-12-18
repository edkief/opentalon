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

async function main(): Promise<void> {
  await slotTests();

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
