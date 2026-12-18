/**
 * The supervisor's `await_specialists` (#103): wait, within a turn, for the
 * background specialists that turn spawned.
 *
 * A supervisor's specialists run as pg-boss jobs, so it waits on their job rows
 * (`schedulerService.waitForJobs`). A background specialist's own
 * `await_specialists` waits on in-process promises instead; see specialist.ts.
 *
 * A result returned here is consumed, the same rule as mid-turn delivery
 * (#101): the job leaves `turnJobIds`, so no notice repeats it and no synthesis
 * turn runs for it. A job still running when the wait ends stays owed, and its
 * result comes later, in this turn or after the reply.
 *
 * Pure (the wait is injected) so tsx tests can drive it.
 */
import { truncateSpecialistResult, type DeliverableJob } from './turn-deliveries';

/** Prefix of the output when some jobs are unfinished; the loop breaker treats it as a poll. */
export const STILL_RUNNING = 'Still running';

export interface AwaitTurnJobsInput {
  jobIds: readonly string[];
  /** Every job id this turn spawned, delivered or not. */
  spawnedThisTurn: ReadonlySet<string>;
  /** The turn's owed jobs; returned ones are removed. */
  turnJobIds: Set<string>;
  timeoutMs: number;
  waitForJobs: (
    ids: string[],
    timeoutMs: number,
    opts: { signal?: AbortSignal; shouldStop?: () => boolean },
  ) => Promise<Map<string, DeliverableJob | undefined>>;
  /** True once the turn has been asked to stop (graceful `/cancel`). */
  shouldStop?: () => boolean;
  /** Aborted on a force `/cancel`. */
  signal?: AbortSignal;
  /** Max chars of each result (`llm.specialistResultTruncateChars`). */
  resultCap: number;
  /** Appended when at least one result is returned. */
  nudge?: string;
}

interface Entry {
  id: string;
  status: string;
  result: string;
}

export async function awaitTurnJobs(input: AwaitTurnJobsInput): Promise<string> {
  const { spawnedThisTurn, turnJobIds } = input;
  const ids = [...new Set(input.jobIds)];
  const entries: Entry[] = [];
  const toWait: string[] = [];

  for (const id of ids) {
    if (!spawnedThisTurn.has(id)) {
      entries.push({
        id,
        status: 'invalid',
        result: 'Not a specialist spawned in this turn. await_specialists only waits on job ids returned by spawn_specialist in the current turn.',
      });
    } else if (!turnJobIds.has(id)) {
      entries.push({
        id,
        status: 'already_delivered',
        result: 'Its result was already given to you earlier in this turn; it is not repeated.',
      });
    } else {
      toWait.push(id);
    }
  }

  const unfinished: string[] = [];
  if (toWait.length > 0) {
    const resolved = await input.waitForJobs(toWait, input.timeoutMs, {
      signal: input.signal,
      shouldStop: input.shouldStop,
    });
    for (const id of toWait) {
      const job = resolved.get(id);
      if (!job) {
        unfinished.push(id);
        entries.push({ id, status: 'running', result: '' });
        continue;
      }
      turnJobIds.delete(id);
      const body = job.status === 'completed' || job.status === 'max_steps_reached'
        ? truncateSpecialistResult(job.result ?? '(no output)', input.resultCap)
        : job.errorMessage ?? job.result ?? '(no output)';
      entries.push({ id, status: job.status, result: body });
    }
  }

  // Report in the order asked.
  const ordered = ids.map((id) => entries.find((e) => e.id === id)!);
  const json = JSON.stringify(ordered, null, 2);
  const anyReturned = ordered.some((e) => e.status === 'completed' || e.status === 'max_steps_reached');
  const tail = anyReturned && input.nudge ? input.nudge : '';

  if (unfinished.length === 0) return json + tail;

  const why = input.signal?.aborted || input.shouldStop?.()
    ? 'the turn was asked to stop'
    : 'the wait timed out';
  return (
    `${STILL_RUNNING}: ${unfinished.length} specialist(s) had not finished when ${why} (${unfinished.join(', ')}). ` +
    `They keep running. Their results will be given to you later in this turn if they finish while you are still working, ` +
    `or in a follow-up turn after you reply. You may wait again, or reply now; do not do their work yourself.\n\n` +
    json + tail
  );
}
