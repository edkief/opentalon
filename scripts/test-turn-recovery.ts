/**
 * Unit tests for startup recovery of interrupted and waiting turns.
 * Covers src/lib/telegram/recovery-plan.ts, plus source invariants for the
 * modules that apply it (they pull in the LLM executor, which tsx can't load).
 * Run: pnpm test:turn-recovery
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PendingTurn } from '../src/lib/db/schema';
import { planRecovery } from '../src/lib/telegram/recovery-plan';

let passed = 0;
let failed = 0;
function eq(name: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.error(`  ✗ ${name}\n      expected: ${JSON.stringify(expected)}\n      actual:   ${JSON.stringify(actual)}`); }
}

const NOW = Date.UTC(2026, 0, 1, 12);
const turn = (turnId: string, chatId: string, secondsAgo: number): PendingTurn => ({
  turnId, chatId, threadId: chatId, agentId: 'default', messageId: 1, scope: 'private',
  userContent: turnId, modelOverride: null, attempts: 0,
  createdAt: new Date(NOW - secondsAgo * 1000), updatedAt: new Date(NOW - secondsAgo * 1000),
});
const LIMITS = { maxAgeMinutes: 10, maxRecovered: 20 };
const run = (pending: PendingTurn[], limits = LIMITS) => {
  const plan = planRecovery(pending, limits, NOW);
  return { resume: plan.resume.map((t) => t.turnId), sweep: plan.sweep.map((s) => `${s.turn.turnId}: ${s.reason}`) };
};

console.log('=== Turn recovery ===\n');

eq('nothing pending', run([]), { resume: [], sweep: [] });
eq('the running turn and the messages behind it all resume, in order',
  run([turn('q3', 'a', 10), turn('q1', 'a', 60), turn('q2', 'a', 30)]),
  { resume: ['q1', 'q2', 'q3'], sweep: [] });
eq('each chat keeps its own order',
  run([turn('b1', 'b', 50), turn('a2', 'a', 20), turn('a1', 'a', 60), turn('b2', 'b', 10)]).resume,
  ['a1', 'b1', 'a2', 'b2']);
eq('an old turn is swept',
  run([turn('old', 'a', 601), turn('edge', 'a', 600), turn('new', 'a', 5)]),
  { resume: ['edge', 'new'], sweep: ['old: older than 10m recency window'] });
eq('past the cap the newest are kept, still oldest first',
  run([turn('t1', 'a', 40), turn('t2', 'b', 30), turn('t3', 'c', 20), turn('t4', 'd', 10)], { ...LIMITS, maxRecovered: 2 }),
  { resume: ['t3', 't4'], sweep: ['t1: exceeds global recovery cap of 2', 't2: exceeds global recovery cap of 2'] });

console.log('\nsource invariants');
{
  const read = (f: string) => readFileSync(join(__dirname, '..', 'src/lib/telegram', f), 'utf8');
  const message = read('message.ts');
  const entry = message.slice(message.indexOf('export async function executeTurn'), message.indexOf('async function runTurn'));
  eq('a message is recorded when it is queued, not when its turn starts',
    entry.indexOf('recordPendingTurn(') > 0 && entry.indexOf('recordPendingTurn(') < entry.indexOf('enqueueForTurn('), true);
  eq('nothing is awaited before it takes its place in the queue',
    entry.slice(0, entry.indexOf('await enqueueForTurn(')).replace(/\/\/.*$/gm, '').includes('await '), false);
  const resume = read('resume-turn.ts');
  const queued = resume.slice(resume.indexOf('enqueueForTurn(key'));
  eq('recovered turns run on the user lane', /\}, 'user'\);/.test(queued), true);
  eq('an attempt is counted when the turn starts, not while it waits',
    queued.includes('incrementTurnAttempts('), true);
  const pendingTurns = readFileSync(join(__dirname, '..', 'src/lib/db/pending-turns.ts'), 'utf8');
  eq('a turn this process is already running is not recovered as well',
    /filter\(\(row\) => !liveTurnIds\.has\(row\.turnId\)\)/.test(pendingTurns), true);
  eq('a turn that never started gets its user row',
    queued.indexOf("role === 'user'") > 0 && queued.indexOf("role === 'user'") < queued.indexOf('getConversationHistory('), true);
}

console.log(`\n${failed === 0 ? '[OK]' : '[FAIL]'} ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
