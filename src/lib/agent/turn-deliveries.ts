/**
 * Mid-turn delivery of background specialist results (#101).
 *
 * A supervisor that spawns a background specialist used to see its result only
 * in a separate synthesis turn, dispatched once the spawning turn had ended.
 * When the specialist finished while the supervisor was still working, the
 * supervisor never saw the result, carried on doing the same work itself, and
 * the synthesis turn answered the question a second time.
 *
 * Now the running turn polls its own jobs at every step boundary
 * (`prepareStep`). A job that has reached a terminal status is handed to the
 * model as a notice at the end of the message list, and is taken out of the
 * turn's job set so no synthesis batch includes it: each result is used once.
 *
 * Kept free of executor imports so tsx tests can load it; the executor itself
 * can't be loaded under tsx.
 */
import type { ModelMessage } from 'ai';

/** The fields of a job row a notice needs. */
export interface DeliverableJob {
  id: string;
  status: string;
  taskDescription: string;
  result: string | null;
  errorMessage: string | null;
  createdAt?: Date | null;
}

/** Statuses after which a job will not change again. */
const TERMINAL = new Set(['completed', 'failed', 'timed_out', 'max_steps_reached']);

export interface TurnDeliveryOptions {
  /** Reads the given job rows. Defaults to the jobs table. */
  fetchJobs?: (ids: readonly string[]) => Promise<DeliverableJob[]>;
  /** Max chars of each result to include (`llm.specialistResultTruncateChars`). */
  resultCap?: number;
  /** Prefix for the log line written when results are delivered. */
  logLabel?: string;
}

export interface TurnDeliveries {
  /**
   * The `prepareStep` message rewriter. Returns the list with every notice
   * delivered so far spliced in, or `undefined` when there is none yet.
   */
  apply(messages: ModelMessage[]): Promise<ModelMessage[] | undefined>;
  /** Ids delivered into this turn. */
  readonly delivered: ReadonlySet<string>;
}

/**
 * Truncates a specialist's result, keeping a trailing "## Result" section (the
 * summary + produced-file-paths contract specialists end with, see
 * `result-contract.ts`) fully intact. Without this, the cap could cut exactly
 * the artifact paths the supervisor needs. Falls back to plain truncation when
 * there is no "## Result" section.
 */
export function truncateSpecialistResult(text: string, maxChars: number): string {
  const marker = '## Result';
  const idx = text.lastIndexOf(marker);
  if (idx === -1) {
    return text.length > maxChars ? text.slice(0, maxChars) + '...[truncated]' : text;
  }
  const body = text.slice(0, idx);
  const resultSection = text.slice(idx);
  if (body.length <= maxChars) return text;
  return `${body.slice(0, maxChars)}...[truncated]\n\n${resultSection}`;
}

/** The notice for the jobs that finished since the previous step. */
export function renderDeliveryNotice(jobs: readonly DeliverableJob[], resultCap: number): string {
  const sections = jobs.map((job) => {
    const label = job.taskDescription.split('\n')[0]?.slice(0, 80) || 'Task';
    const body = job.status === 'completed' || job.status === 'max_steps_reached'
      ? truncateSpecialistResult(job.result ?? '(no output)', resultCap)
      : job.errorMessage ?? job.result ?? '(no output)';
    const statusNote = job.status === 'completed' ? '' : ` [${job.status}]`;
    return `### ${label}${statusNote}\n${body}`;
  });
  const single = jobs.length === 1;
  return [
    '[Background specialist result: delivered automatically by the system, not written by the user]',
    '',
    `${single ? 'A background specialist' : `${jobs.length} background specialists`} you started earlier in this turn ${single ? 'has' : 'have'} finished:`,
    '',
    sections.join('\n\n'),
    '',
    `This is the result of work you delegated. Use it in your reply; do not redo the work. ` +
      `It will not be delivered again, and no follow-up turn will repeat it.`,
  ].join('\n');
}

async function defaultFetchJobs(ids: readonly string[]): Promise<DeliverableJob[]> {
  const { getJobsByIds } = await import('../db/jobs');
  return getJobsByIds(ids);
}

/**
 * Tracks the background jobs a supervisor turn spawned and delivers each one
 * into the turn once it finishes.
 *
 * `turnJobIds` is the caller's set (spawn_specialist adds to it). Every id that
 * gets delivered is removed from it, so once the turn is over the set holds
 * only the jobs that still need a synthesis turn.
 *
 * An override from `prepareStep` lasts one step: the AI SDK builds every step's
 * list from the initial messages plus the responses so far. So each notice
 * remembers where it went, as an index into that SDK list (the list length when
 * it arrived, which is always just after the previous step's tool results), and
 * every call splices all of them back in at their places.
 */
export function createTurnDeliveries(turnJobIds: Set<string>, options: TurnDeliveryOptions = {}): TurnDeliveries {
  const fetchJobs = options.fetchJobs ?? defaultFetchJobs;
  const resultCap = options.resultCap ?? 3000;
  const delivered = new Set<string>();
  const notices: Array<{ at: number; message: ModelMessage }> = [];

  async function collect(at: number): Promise<void> {
    const waiting = [...turnJobIds].filter((id) => !delivered.has(id));
    if (waiting.length === 0) return;
    let rows: DeliverableJob[];
    try {
      rows = await fetchJobs(waiting);
    } catch (err) {
      // A failed lookup only delays delivery to the next step, or to synthesis.
      console.error('[TurnDeliveries] Could not read background jobs:', err);
      return;
    }
    const finished = rows
      .filter((job) => waiting.includes(job.id) && TERMINAL.has(job.status))
      .sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));
    if (finished.length === 0) return;
    for (const job of finished) {
      delivered.add(job.id);
      turnJobIds.delete(job.id);
    }
    notices.push({ at, message: { role: 'user', content: renderDeliveryNotice(finished, resultCap) } });
    console.log(
      `[TurnDeliveries] ${options.logLabel ? `${options.logLabel}: ` : ''}delivered ${finished.length} background result(s) into the turn (${finished.map((j) => j.id).join(', ')})`,
    );
  }

  return {
    delivered,
    async apply(messages) {
      await collect(messages.length);
      if (notices.length === 0) return undefined;
      const out = [...messages];
      // Splice from the last place backwards so earlier indexes stay valid;
      // notices sharing a place keep their order.
      for (let i = notices.length - 1; i >= 0; i--) {
        const { at, message } = notices[i];
        out.splice(Math.min(at, out.length), 0, message);
      }
      return out;
    },
  };
}
