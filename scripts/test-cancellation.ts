/**
 * Unit tests for the turn cancellation registry behind /cancel.
 * Covers src/lib/agent/cancellation.ts and abort-race.ts.
 * Run: pnpm test:cancellation
 */

import { turnCancellation, cancellationRegistry } from '../src/lib/agent/cancellation';
import { raceAbort } from '../src/lib/agent/abort-race';

let passed = 0;
let failed = 0;
function eq(name: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.error(`  ✗ ${name}\n      expected: ${JSON.stringify(expected)}\n      actual:   ${JSON.stringify(actual)}`); }
}

console.log('=== Turn cancellation ===\n');

console.log('no turn running');
eq('request on an idle chat reports nothing to cancel',
  turnCancellation.request('idle-chat'), { status: 'none' });
eq('isRunning false', turnCancellation.isRunning('idle-chat'), false);

console.log('\ngraceful stop');
{
  const t = turnCancellation.register('chat-a', 'turn-1');
  eq('shouldStop false before any request', t.shouldStop(), false);
  eq('signal not aborted before any request', t.signal.aborted, false);
  eq('request returns graceful', turnCancellation.request('chat-a'), { status: 'graceful' });
  eq('shouldStop true after request', t.shouldStop(), true);
  eq('graceful does NOT abort the signal', t.signal.aborted, false);
  eq('requested reports graceful', turnCancellation.requested('chat-a'), 'graceful');
  turnCancellation.unregister('chat-a', 'turn-1');
}

console.log('\nescalation: a second /cancel forces');
{
  const t = turnCancellation.register('chat-b', 'turn-1');
  turnCancellation.request('chat-b');
  eq('second request escalates to force',
    turnCancellation.request('chat-b'), { status: 'force', escalated: true });
  eq('signal aborted', t.signal.aborted, true);
  eq('shouldStop false once escalated (signal carries it now)', t.shouldStop(), false);
  turnCancellation.unregister('chat-b', 'turn-1');
}

console.log('\nexplicit force');
{
  const t = turnCancellation.register('chat-c', 'turn-1');
  eq('force from a clean state is not an escalation',
    turnCancellation.request('chat-c', 'force'), { status: 'force', escalated: false });
  eq('signal aborted immediately', t.signal.aborted, true);
  turnCancellation.unregister('chat-c', 'turn-1');
}

console.log('\nforce cascades into the turn\'s specialists');
{
  const jobIds = new Set<string>();
  const t = turnCancellation.register('chat-d', 'turn-1', jobIds);
  const specA = cancellationRegistry.register('spec-a');
  const specB = cancellationRegistry.register('spec-b');
  jobIds.add('spec-a');
  jobIds.add('spec-b');
  turnCancellation.request('chat-d', 'force');
  eq('turn signal aborted', t.signal.aborted, true);
  eq('specialist a aborted', specA.signal.aborted, true);
  eq('specialist b aborted', specB.signal.aborted, true);
  cancellationRegistry.unregister('spec-a');
  cancellationRegistry.unregister('spec-b');
  turnCancellation.unregister('chat-d', 'turn-1');
}

console.log('\ngraceful leaves specialists alone');
{
  const jobIds = new Set<string>(['spec-c']);
  const spec = cancellationRegistry.register('spec-c');
  turnCancellation.register('chat-e', 'turn-1', jobIds);
  turnCancellation.request('chat-e');
  eq('specialist not aborted', spec.signal.aborted, false);
  cancellationRegistry.unregister('spec-c');
  turnCancellation.unregister('chat-e', 'turn-1');
}

console.log('\nunregister is turn-scoped');
{
  turnCancellation.register('chat-f', 'turn-1');
  // A stale unregister from a turn that already lost the slot must not clear
  // the newer turn the user is actually watching.
  turnCancellation.register('chat-f', 'turn-2');
  turnCancellation.unregister('chat-f', 'turn-1');
  eq('newer turn survives a stale unregister', turnCancellation.isRunning('chat-f'), true);
  turnCancellation.unregister('chat-f', 'turn-2');
  eq('matching unregister clears it', turnCancellation.isRunning('chat-f'), false);
}

console.log('\nre-registering the same chat replaces the stale entry');
{
  const first = turnCancellation.register('chat-g', 'turn-1');
  const second = turnCancellation.register('chat-g', 'turn-2');
  turnCancellation.request('chat-g', 'force');
  eq('newest turn is the one cancelled', second.signal.aborted, true);
  eq('stale turn untouched', first.signal.aborted, false);
  turnCancellation.unregister('chat-g', 'turn-2');
}

async function abortRace(): Promise<void> {
  const outcome = (p: Promise<unknown>) =>
    p.then((v) => `value:${v}`, (e: Error) => `${e.name}:${e.message}`);

  console.log('\nforce cancel does not wait for a tool that ignores the signal (#99)');
  {
    const t = turnCancellation.register('chat-h', 'turn-1');
    const hungTool = new Promise<string>(() => {});
    const raced = outcome(raceAbort(hungTool, t.signal));
    turnCancellation.request('chat-h', 'force');
    eq('rejects with an AbortError at once', await raced, 'AbortError:Turn cancelled');
    turnCancellation.unregister('chat-h', 'turn-1');
  }

  console.log('\ngraceful cancel lets the running step finish');
  {
    const t = turnCancellation.register('chat-i', 'turn-1');
    const raced = outcome(raceAbort(new Promise((r) => setTimeout(() => r('done'), 10)), t.signal));
    turnCancellation.request('chat-i');
    eq('the step result is kept', await raced, 'value:done');
    turnCancellation.unregister('chat-i', 'turn-1');
  }

  console.log('\nwithout an abort the work decides');
  {
    const { signal } = new AbortController();
    eq('value passes through', await outcome(raceAbort(Promise.resolve('ok'), signal)), 'value:ok');
    eq('error passes through', await outcome(raceAbort(Promise.reject(new Error('503')), signal)), 'Error:503');
    eq('no signal', await outcome(raceAbort(Promise.resolve('ok'), undefined)), 'value:ok');
    eq('already aborted', await outcome(raceAbort(new Promise(() => {}), AbortSignal.abort())), 'AbortError:Turn cancelled');
  }

  console.log('\nabandoned work that fails later is not an unhandled rejection');
  {
    let unhandled = 0;
    const count = () => { unhandled++; };
    process.on('unhandledRejection', count);
    const controller = new AbortController();
    const raced = outcome(raceAbort(new Promise((_, rej) => setTimeout(() => rej(new Error('late')), 5)), controller.signal));
    controller.abort();
    await raced;
    await new Promise((r) => setTimeout(r, 20));
    process.off('unhandledRejection', count);
    eq('none reported', unhandled, 0);
  }
}

void abortRace().then(() => {
  console.log(`\n${failed === 0 ? '[OK]' : '[FAIL]'} ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
});
