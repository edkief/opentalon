import { db, pgClient } from './index';
import { jobs, specialistRuns } from './schema';
import { eq, inArray, and, isNull } from 'drizzle-orm';
import type { Job, NewJob } from './schema';
import { configManager } from '../config';

/** Postgres NOTIFY channel used by scheduler.waitForJobs() for event-driven
 *  specialist-completion waits instead of polling the jobs table. */
export const JOB_STATUS_CHANNEL = 'opentalon_job_status';

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'max_steps_reached']);

export function getMaxResumeCount(): number {
  return configManager.get().llm?.maxResume ?? 5;
}

export function canResumeJob(job: Job): { canResume: boolean; reason?: string } {
  const maxResume = getMaxResumeCount();
  const currentCount = job.resumeCount ?? 0;

  if (currentCount >= maxResume) {
    return { canResume: false, reason: `Maximum resume limit (${maxResume}) reached` };
  }
  return { canResume: true };
}

export async function createJob(
  data: Omit<NewJob, 'id' | 'createdAt' | 'updatedAt'>,
  id?: string
): Promise<string> {
  const jobId = id ?? crypto.randomUUID();
  await db.insert(jobs).values({ id: jobId, ...data });
  return jobId;
}

export async function updateJobStatus(
  id: string,
  status: Job['status'],
  result?: string,
  errorMessage?: string,
  maxStepsUsed?: number
): Promise<void> {
  await db
    .update(jobs)
    .set({ status, result, errorMessage, maxStepsUsed, updatedAt: new Date() })
    .where(eq(jobs.id, id));

  if (TERMINAL_STATUSES.has(status)) {
    // Best-effort: notify listeners (scheduler.waitForJobs) that this job
    // reached a terminal state. Failure here must never break the status
    // update itself — waitForJobs also falls back to periodic polling.
    pgClient.notify(JOB_STATUS_CHANNEL, id).catch((err) => {
      console.error('[Jobs] Failed to notify job status change:', err);
    });
  }
}

export async function getJobById(id: string): Promise<Job | undefined> {
  const result = await db.select().from(jobs).where(eq(jobs.id, id)).limit(1);
  return result[0];
}

export async function getJobsByIds(ids: readonly string[]): Promise<Job[]> {
  if (ids.length === 0) return [];
  return db.select().from(jobs).where(inArray(jobs.id, [...ids]));
}

export async function getJobsByChatId(chatId: string, limit = 10): Promise<Job[]> {
  return db.select().from(jobs).where(eq(jobs.chatId, chatId)).limit(limit);
}

export async function getRunningJobs(): Promise<Job[]> {
  return db.select().from(jobs).where(inArray(jobs.status, ['pending', 'running']));
}

/**
 * The jobs in flight for one owner in a chat (#105): the scheduled run named by
 * `runScopeId`, or the conversation itself when it is omitted. Never both, since
 * the two overlap and each would take the other's work for its own.
 */
export async function getRunningJobsForChat(chatId: string, runScopeId?: string): Promise<Job[]> {
  return db.select().from(jobs)
    .where(and(
      eq(jobs.chatId, chatId),
      inArray(jobs.status, ['pending', 'running']),
      runScopeId ? eq(jobs.runScopeId, runScopeId) : isNull(jobs.runScopeId),
    ))
    // A fixed order: the list goes into prompts, where a reshuffle reads as a change.
    .orderBy(jobs.createdAt, jobs.id);
}

export async function getMaxStepsJobs(): Promise<Job[]> {
  return db.select().from(jobs).where(eq(jobs.status, 'max_steps_reached'));
}

export async function cancelRunningJobs(): Promise<void> {
  await db
    .update(jobs)
    .set({ status: 'failed', errorMessage: 'Service restart', updatedAt: new Date() })
    .where(inArray(jobs.status, ['pending', 'running']));
}

export const INTERRUPTED_BY_RESTART ='Interrupted: OpenTalon restarted while this job was in flight';

/**
 * Startup sweep: a job is executed in-process, so a restart kills everything
 * that was running. Rows left `running` (and `pending` rows whose task is no
 * longer queued in pg-boss — it was already handed to the in-memory chat
 * queue, which died with the process) are marked failed, and their
 * orchestration rows (`specialist_runs`) are marked errored, so neither the
 * dashboard nor a supervisor's "Background Specialists In Progress" list keeps
 * showing work nobody is doing.
 *
 * Must run before the one-off worker is registered, and assumes this process
 * is the only worker (one bot process per deployment): another live worker's
 * jobs would be swept too.
 *
 * @param stillQueued ids of `pending` jobs whose pg-boss task is still waiting
 *                    to run; those are left alone.
 * @returns the jobs it failed, with their batch id for batch delivery.
 */
export async function failInterruptedJobs(
  stillQueued: ReadonlySet<string>,
): Promise<Array<{ id: string; batchId: string | null }>> {
  const inFlight = await db
    .select({ id: jobs.id, status: jobs.status, batchId: jobs.batchId })
    .from(jobs)
    .where(inArray(jobs.status, ['pending', 'running']));
  const dead = inFlight.filter((j) => j.status === 'running' || !stillQueued.has(j.id));

  if (dead.length > 0) {
    await db
      .update(jobs)
      .set({ status: 'failed', errorMessage: INTERRUPTED_BY_RESTART, updatedAt: new Date() })
      .where(and(inArray(jobs.id, dead.map((j) => j.id)), inArray(jobs.status, ['pending', 'running'])));
  }

  // Orchestration rows are written from spawn events, including runs with no
  // `jobs` row (cron runs), so sweep every `running` one except those whose
  // job is still queued.
  const runningRuns = await db
    .select({ specialistId: specialistRuns.specialistId })
    .from(specialistRuns)
    .where(eq(specialistRuns.status, 'running'));
  const deadRuns = runningRuns.map((r) => r.specialistId).filter((id) => !stillQueued.has(id));
  if (deadRuns.length > 0) {
    await db
      .update(specialistRuns)
      .set({ status: 'error', result: INTERRUPTED_BY_RESTART, updatedAt: new Date() })
      .where(and(inArray(specialistRuns.specialistId, deadRuns), eq(specialistRuns.status, 'running')));
  }

  for (const j of dead) {
    pgClient.notify(JOB_STATUS_CHANNEL, j.id).catch(() => {});
  }
  return dead;
}

export const LOST_JOB = 'Lost: OpenTalon stopped tracking this job without recording a result';

/** Ids of every job currently marked `running`, across all chats. */
export async function getRunningJobIds(): Promise<string[]> {
  const rows = await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.status, 'running'));
  return rows.map((r) => r.id);
}

/**
 * Marks the given jobs failed as lost (see the leak reaper in
 * `src/lib/scheduler/leak-reaper.ts`), with their `running` specialist_runs
 * rows. Only rows still `running` are touched, so a job that finished between
 * the caller's check and this update keeps its real result.
 *
 * @returns the jobs it failed, with their batch id for batch delivery.
 */
export async function failLostJobs(ids: readonly string[]): Promise<Array<{ id: string; batchId: string | null }>> {
  if (ids.length === 0) return [];
  const lost = await db
    .update(jobs)
    .set({ status: 'failed', errorMessage: LOST_JOB, updatedAt: new Date() })
    .where(and(inArray(jobs.id, [...ids]), eq(jobs.status, 'running')))
    .returning({ id: jobs.id, batchId: jobs.batchId });
  if (lost.length === 0) return [];

  await db
    .update(specialistRuns)
    .set({ status: 'error', result: LOST_JOB, updatedAt: new Date() })
    .where(and(inArray(specialistRuns.specialistId, lost.map((j) => j.id)), eq(specialistRuns.status, 'running')));

  for (const j of lost) {
    pgClient.notify(JOB_STATUS_CHANNEL, j.id).catch(() => {});
  }
  return lost;
}

export async function createResumedJob(
  originalJob: Job,
  additionalSteps?: number,
  userGuidance?: string
): Promise<string> {
  const id = crypto.randomUUID();
  // Default additional steps to same as original maxStepsUsed (or 15 if unknown)
  const steps = additionalSteps ?? originalJob.maxStepsUsed ?? 15;

  // Build task description with original result as context
  let taskDescription = '[RESUMED]\n';
  taskDescription += `Original task: ${originalJob.taskDescription}\n\n`;

  if (originalJob.result) {
    taskDescription += `Original result:\n${originalJob.result}\n\n`;
  }

  if (userGuidance) {
    taskDescription += `[User guidance]: ${userGuidance}`;
  }

  await db.insert(jobs).values({
    id,
    chatId: originalJob.chatId,
    status: 'pending',
    taskDescription,
    result: originalJob.result,
    resumeOf: originalJob.id,
    maxStepsUsed: steps,
    userGuidance: userGuidance ?? null,
    resumeCount: (originalJob.resumeCount ?? 0) + 1,
    runScopeId: originalJob.runScopeId,
  });
  return id;
}
