/**
 * Unit tests for the process-wide turn queue.
 * Covers src/lib/concurrency/turn-queue.ts.
 * Run: pnpm test:turn-queue
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  enqueueForTurn,
  hasQueuedTurn,
  serializationKey,
  toTurnKey,
  turnKeyOf,
  __setSerializationKeyForTest,
} from '../src/lib/concurrency/turn-queue';

let passed = 0;
let failed = 0;
function eq(name: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.error(`  ✗ ${name}\n      expected: ${JSON.stringify(expected)}\n      actual:   ${JSON.stringify(actual)}`); }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Resolves once every queued chain has drained. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await sleep(2);
}

async function main(): Promise<void> {
  console.log('=== Turn queue ===\n');

  console.log('key derivation');
  eq('a bare chatId names that chat\'s root thread',
    toTurnKey('123'), { threadId: '123', chatId: '123' });
  eq('a full key passes through',
    toTurnKey({ threadId: '123:t7', chatId: '123' }), { threadId: '123:t7', chatId: '123' });
  eq('serialization is per chat by default',
    serializationKey({ threadId: '123:t7', chatId: '123' }), '123');
  eq('two threads on one chat share a key today',
    turnKeyOf({ threadId: '123:t7', chatId: '123' }), turnKeyOf({ threadId: '123:t9', chatId: '123' }));

  console.log('\nsame chat: turns serialize');
  {
    const log: string[] = [];
    const task = (id: string, ms: number) => async () => {
      log.push(`${id}:start`);
      await sleep(ms);
      log.push(`${id}:end`);
    };
    // B is deliberately faster than A: without a queue it would finish first.
    enqueueForTurn('chat-a', task('A', 40));
    enqueueForTurn('chat-a', task('B', 5));
    await settle();
    eq('no interleaving', log, ['A:start', 'A:end', 'B:start', 'B:end']);
  }

  console.log('\ndifferent chats: turns run in parallel');
  {
    const log: string[] = [];
    const task = (id: string) => async () => {
      log.push(`${id}:start`);
      await sleep(20);
      log.push(`${id}:end`);
    };
    enqueueForTurn('chat-x', task('X'));
    enqueueForTurn('chat-y', task('Y'));
    await settle();
    eq('both start before either finishes', log, ['X:start', 'Y:start', 'X:end', 'Y:end']);
  }

  console.log('\na failing turn does not stall the ones behind it');
  {
    const log: string[] = [];
    enqueueForTurn('chat-f', async () => { throw new Error('boom (expected — logged above)'); });
    enqueueForTurn('chat-f', async () => { log.push('after'); });
    await settle();
    eq('the next turn still runs', log, ['after']);
  }

  console.log('\nidle conversations do not leak map entries');
  {
    enqueueForTurn('chat-leak', async () => { await sleep(5); });
    eq('tracked while in flight', hasQueuedTurn('chat-leak'), true);
    await settle();
    eq('dropped once drained', hasQueuedTurn('chat-leak'), false);
  }

  console.log('\nlanes: user turns and background jobs do not wait for each other');
  {
    const log: string[] = [];
    let releaseJob!: () => void;
    const jobHeld = new Promise<void>((r) => { releaseJob = r; });
    const job = enqueueForTurn('chat-l', async () => { log.push('job:start'); await jobHeld; log.push('job:end'); });
    await enqueueForTurn('chat-l', async () => { log.push('user'); }, 'user');
    eq('a user turn finishes while a background job still runs', log, ['job:start', 'user']);
    eq('the job lane is still busy', hasQueuedTurn('chat-l'), true);
    eq('the user lane is free', hasQueuedTurn('chat-l', 'user'), false);
    releaseJob();
    await job;

    let releaseUser!: () => void;
    const userHeld = new Promise<void>((r) => { releaseUser = r; });
    let jobRan = false;
    const user = enqueueForTurn('chat-l', () => userHeld, 'user');
    // A user turn that spawns a background specialist: the job starts without
    // waiting for the turn that spawned it.
    await enqueueForTurn('chat-l', async () => { jobRan = true; });
    eq('a background job runs while a user turn is still going', jobRan, true);
    releaseUser();
    await user;
  }

  console.log('\nuser lane: the second question sees the first answer (#99)');
  {
    const transcript: string[] = [];
    const seen: Record<string, string[]> = {};
    const turn = (n: number, ms: number) => async () => {
      transcript.push(`Q${n}`);
      seen[`Q${n}`] = [...transcript];
      await sleep(ms);
      transcript.push(`A${n}`);
    };
    const first = enqueueForTurn('chat-q', turn(1, 30), 'user');
    eq('busy while the first turn runs', hasQueuedTurn('chat-q', 'user'), true);
    await Promise.all([first, enqueueForTurn('chat-q', turn(2, 1), 'user')]);
    eq('turn 2 starts from a complete transcript', seen.Q2, ['Q1', 'A1', 'Q2']);
    eq('transcript order', transcript, ['Q1', 'A1', 'Q2', 'A2']);
  }

  // message.ts pulls in the LLM executor, which tsx can't load, so how it uses
  // the queue is checked in its source.
  console.log('\ntelegram turns use the user lane (source invariants)');
  {
    const source = readFileSync(join(__dirname, '..', 'src/lib/telegram/message.ts'), 'utf8');
    const entry = source.slice(source.indexOf('export async function executeTurn'), source.indexOf('async function runTurn'));
    const body = source.slice(source.indexOf('async function runTurn'));
    eq('executeTurn runs the turn on the user lane',
      /await enqueueForTurn\(key, async \(\) => \{[^}]*await runTurn\([\s\S]*\}, 'user'\);/.test(entry), true);
    eq('history is loaded inside the queued turn, not before it',
      [entry.includes('loadTurnHistory'), body.includes('loadTurnHistory')], [false, true]);
    eq('every transcript write in the turn is awaited',
      [(body.match(/addMessage\(/g) ?? []).length, (body.match(/await addMessage\(/g) ?? []).length], [3, 3]);
    const inbound = source.slice(source.indexOf('async function handleInbound'), source.indexOf('export async function executeTurn'));
    eq('a guidance answer is handled before anything is queued',
      inbound.indexOf('resolveUserInput(') > 0 && inbound.indexOf('resolveUserInput(') < inbound.indexOf('executeTurn('), true);
  }

  console.log('\nthe returned promise');
  {
    let after = false;
    const outcome = await enqueueForTurn('chat-p', async () => { throw new Error('boom (expected — logged above)'); }, 'user')
      .then(() => 'resolved', () => 'rejected');
    eq('resolves even when the task fails', outcome, 'resolved');
    await enqueueForTurn('chat-p', async () => { await sleep(5); after = true; }, 'user');
    eq('settles after the task is done', after, true);
  }

  console.log('\nper-thread flip: threads in one chat run in parallel');
  {
    const restore = __setSerializationKeyForTest((k) => k.threadId);
    try {
      eq('the flip splits the key', turnKeyOf({ threadId: '55:t1', chatId: '55' }), '55:t1');

      const log: string[] = [];
      const task = (id: string) => async () => {
        log.push(`${id}:start`);
        await sleep(20);
        log.push(`${id}:end`);
      };
      enqueueForTurn({ threadId: '55:t1', chatId: '55' }, task('T1'));
      enqueueForTurn({ threadId: '55:t2', chatId: '55' }, task('T2'));
      await settle();
      eq('two threads on one chat overlap', log, ['T1:start', 'T2:start', 'T1:end', 'T2:end']);

      // Same thread still serializes under the flip.
      const same: string[] = [];
      enqueueForTurn({ threadId: '55:t1', chatId: '55' }, async () => { same.push('a:start'); await sleep(20); same.push('a:end'); });
      enqueueForTurn({ threadId: '55:t1', chatId: '55' }, async () => { same.push('b:start'); same.push('b:end'); });
      await settle();
      eq('one thread still serializes', same, ['a:start', 'a:end', 'b:start', 'b:end']);
    } finally {
      restore();
    }
    eq('restored to per-chat', turnKeyOf({ threadId: '55:t1', chatId: '55' }), '55');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
