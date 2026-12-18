import { PgBoss, Job } from 'pg-boss';
import { CronExpressionParser } from 'cron-parser';
import { configManager } from '../config';
import { pgClient } from '../db';
import { getJobById, JOB_STATUS_CHANNEL } from '../db/jobs';
import { startLeakReaper } from './leak-reaper';
import type { Job as AppJob } from '../db/schema';

export type TaskRunFn = (data: TaskData) => Promise<void>;

// Workflow queues (imported lazily to avoid circular deps)
export const WORKFLOW_NODE_QUEUE = 'workflow-node-execution';
export const WORKFLOW_RESUME_QUEUE = 'workflow-resume';

export const TASK_QUEUE_PREFIX = 'task-';
export const ONE_OFF_QUEUE = 'once-off-tasks';
/** pg-boss worker concurrency of ONE_OFF_QUEUE; its handler returns at once (see initialize). */
const ONE_OFF_WORKER_CONCURRENCY = 2;
const SCHEDULER_REQUEST_QUEUE = 'scheduler-requests';
const DISABLED_TASKS_QUEUE = 'scheduler-disabled';

// #27: conversation-history semantic indexing. HISTORY_GIST_QUEUE runs one
// cheap-model gist per turn (post-turn, never in the response path).
// HISTORY_BACKFILL_QUEUE walks existing conversations in resumable batches.
export const HISTORY_GIST_QUEUE = 'history-gist-index';
export const HISTORY_BACKFILL_QUEUE = 'history-backfill';
const HISTORY_BACKFILL_BATCH_SIZE = 25;

export interface HistoryGistJob {
  turnId: string;
  scope: 'private' | 'shared';
}

export interface HistoryBackfillJob {
  cursor: string | null; // ISO createdAt of last processed turn (exclusive)
  processed: number;
  total: number;
}

/** Data payload stored with every pg-boss schedule and propagated to each job. */
export interface TaskData {
  taskId: string;
  chatId: string;
  description: string;
  /** Set for background specialist jobs so the handler can emit orchestration events. */
  specialistId?: string;
  /**
   * Thread the task writes into. Optional so jobs already queued when this
   * deploys still run — the handler falls back to chatId, which is the
   * root-thread id and therefore today's behaviour.
   */
  threadId?: string;
  /** Persona to use when running this task. Defaults to the chat's active agent. */
  agentId?: string;
  /** ID of the agent that called spawn_specialist — used to check sub-agent spawn permissions. */
  spawningAgentId?: string;
  /** ID of the specialist that spawned this one (depth=2 background sub-agents). */
  parentSpecialistId?: string;
  /** Conversation turn that triggered this job (links runs to the Thought Stream turn). */
  turnId?: string;
  /** Whether this task is currently enabled (true) or disabled (false). */
  enabled?: boolean;
  /** Set on one-off tasks that synthesize results from multiple background specialists. */
  synthesis?: boolean;
  /** Task-scoped tool subset for a background specialist (#19 part 3); undefined = full set. */
  specialistToolNames?: string[];
  /** Supervisor context snapshot for background specialists — preserved separately
   * from `description` so the worker can deliver it as `## Context from Supervisor`
   * rather than embedding it into the task text. */
  contextSnapshot?: string;
  /** Set on a resume of a scheduled run that hit its step limit (#86): that
   * run's orchestration id. Its stored turn is replayed as history. */
  resumeOfRunId?: string;
  /** Step budget for this run; overrides the agent's maxSteps. */
  maxSteps?: number;
}

/** Shape returned by getSchedules() — adds computed nextRunAt for convenience. */
export interface ScheduleView {
  taskId: string;
  chatId: string;
  description: string;
  agentId?: string;
  cron: string;
  nextRunAt: string | null;
  enabled: boolean;
}

export interface OneOffTaskView {
  taskId: string;
  chatId: string;
  description: string;
  agentId?: string;
  runAt: string;
  state: 'created' | 'retry' | 'active' | 'completed' | 'cancelled' | 'failed';
  /** True when cancelOneOffTask() would accept this task (queued, user-scheduled). */
  cancellable: boolean;
}

export interface CancelOneOffResult {
  state: 'cancelled' | 'already_running' | 'already_finished' | 'not_cancellable' | 'not_found';
}

/**
 * ONE_OFF_QUEUE is shared with background specialists and batch synthesis.
 * Those have their own cancel/resume paths and a `jobs` row that would be left
 * dangling, so only plain user-scheduled one-offs can be cancelled here.
 */
function isUserOneOff(data: TaskData): boolean {
  return !data.specialistId && !data.synthesis;
}

interface ScheduleRequestJob {
  op: 'upsert' | 'disable' | 'enable' | 'execute' | 'cancel';
  taskId: string;
  chatId?: string;
  description?: string;
  cronExpression?: string;
  agentId?: string;
  /** For op='cancel': the specialistId (= pg-boss job id) to abort. */
  specialistId?: string;
}

export function computeNextRun(expr: string, tz?: string): Date | undefined {
  try {
    return CronExpressionParser.parse(expr, { tz: tz ?? 'UTC' }).next().toDate();
  } catch {
    return undefined;
  }
}

// ── pg-boss singleton (one per Node.js process) ───────────────────────────────
//
// Both the bot process and the Next.js process get their own pg-boss instance.
// The bot registers the worker; Next.js is producer-only.  pg-boss coordinates
// schedule monitoring across instances via DB-level SKIP LOCKED — only one
// instance creates each scheduled job per tick, and only the bot's worker
// processes jobs.

declare global {
  // eslint-disable-next-line no-var
  var __pgBoss: PgBoss | undefined;
}

async function getBoss(): Promise<PgBoss> {
  if (!globalThis.__pgBoss) {
    const boss = new PgBoss({
      connectionString:
        process.env.DATABASE_URL ?? 'postgres://localhost:5432/postgres',
      max: 3,
      // Ensure cron-based scheduling is enabled and monitored
      schedule: true,
      cronMonitorIntervalSeconds: 10,
      cronWorkerIntervalSeconds: 10,
      clockMonitorIntervalSeconds: 10,
    });
    boss.on('error', (err) => console.error('[pg-boss]', err));
    await boss.start();
    globalThis.__pgBoss = boss;
  }
  return globalThis.__pgBoss;
}

// ── Persistent disabled-task store (pg-boss queue used as a key-value store) ──
// Disabled tasks are stored as 'created' jobs in DISABLED_TASKS_QUEUE.
// This persists across process restarts and is visible to all processes.

interface DisabledTaskData extends TaskData {
  cron: string;
}

async function getDisabledTaskJobs(): Promise<Job<DisabledTaskData>[]> {
  const boss = await getBoss();
  await boss.createQueue(DISABLED_TASKS_QUEUE);
  const jobs = await boss.findJobs<DisabledTaskData>(DISABLED_TASKS_QUEUE);
  return jobs.filter((j) => j.state === 'created') as Job<DisabledTaskData>[];
}

async function isTaskDisabled(taskId: string): Promise<boolean> {
  const jobs = await getDisabledTaskJobs();
  return jobs.some((j) => j.data.taskId === taskId);
}

async function persistDisabledTask(data: DisabledTaskData): Promise<void> {
  const boss = await getBoss();
  await boss.createQueue(DISABLED_TASKS_QUEUE);
  // Use singletonKey to prevent duplicate entries for the same taskId
  await boss.send(DISABLED_TASKS_QUEUE, data, { singletonKey: data.taskId });
}

async function clearDisabledTask(taskId: string): Promise<void> {
  const boss = await getBoss();
  await boss.createQueue(DISABLED_TASKS_QUEUE);
  const jobs = await boss.findJobs<DisabledTaskData>(DISABLED_TASKS_QUEUE);
  for (const job of jobs) {
    if (job.data.taskId === taskId && job.state === 'created') {
      await boss.cancel(DISABLED_TASKS_QUEUE, job.id);
    }
  }
}

// ── SchedulerService ──────────────────────────────────────────────────────────

class SchedulerService {
  private taskRunFn: TaskRunFn | null = null;
  private readonly registeredQueues = new Set<string>();
  private syncTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * Waits for a set of job IDs (our own `jobs` table rows — typically
   * specialist runs) to reach a terminal status, event-driven via Postgres
   * LISTEN/NOTIFY instead of polling every 2s. `db/jobs.ts#updateJobStatus`
   * issues a NOTIFY on JOB_STATUS_CHANNEL with the job id as payload whenever
   * a job becomes terminal; we LISTEN on that channel and re-check only the
   * jobs that were just notified. A coarse fallback poll (every 5s) covers
   * the case where a job was already terminal before we started listening,
   * or a notification was dropped (e.g. connection blip) — this still cuts
   * DB load and latency dramatically versus the previous 2s poll-everything
   * loop, while remaining correct if NOTIFY delivery isn't guaranteed.
   *
   * Returns a map of jobId -> the job row (undefined if it never resolved
   * within timeoutMs, e.g. deleted or genuinely still running).
   */
  async waitForJobs(
    ids: string[],
    timeoutMs = 120_000,
    opts: {
      /** Ends the wait early, e.g. a force `/cancel` of the waiting turn. */
      signal?: AbortSignal;
      /** Polled about every 500 ms; true ends the wait early (a graceful `/cancel`). */
      shouldStop?: () => boolean;
    } = {},
  ): Promise<Map<string, AppJob | undefined>> {
    const results = new Map<string, AppJob | undefined>();
    const pending = new Set(ids);
    if (pending.size === 0) return results;

    const isTerminal = (job: AppJob | undefined): boolean =>
      !!job && (job.status === 'completed' || job.status === 'failed' || job.status === 'timed_out' || job.status === 'max_steps_reached');

    // Fast path: some/all may already be terminal before we start listening.
    await Promise.all(
      ids.map(async (id) => {
        const job = await getJobById(id);
        if (isTerminal(job)) {
          results.set(id, job);
          pending.delete(id);
        }
      }),
    );
    if (pending.size === 0 || opts.signal?.aborted || opts.shouldStop?.()) return results;

    return new Promise((resolve) => {
      let settled = false;
      let listenSub: { unlisten(): Promise<void> } | undefined;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearInterval(fallbackTimer);
        clearTimeout(deadlineTimer);
        if (stopTimer) clearInterval(stopTimer);
        opts.signal?.removeEventListener('abort', finish);
        listenSub?.unlisten().catch(() => {});
        resolve(results);
      };

      const checkOne = async (id: string) => {
        if (!pending.has(id)) return;
        const job = await getJobById(id);
        if (isTerminal(job)) {
          results.set(id, job);
          pending.delete(id);
          if (pending.size === 0) finish();
        }
      };

      pgClient
        .listen(JOB_STATUS_CHANNEL, (payload) => {
          void checkOne(payload);
        })
        .then((sub) => {
          // Finished before LISTEN attached: release it now, or it leaks.
          if (settled) sub.unlisten().catch(() => {});
          else listenSub = sub;
        })
        .catch((err) => {
          console.error('[Scheduler] waitForJobs: failed to LISTEN, relying on fallback poll:', err);
        });

      // Safety-net poll — much coarser than the old 2s loop, only needed for
      // jobs that finished before LISTEN attached or if a NOTIFY was missed.
      const fallbackTimer = setInterval(() => {
        void Promise.all([...pending].map(checkOne));
      }, 5_000);

      const deadlineTimer = setTimeout(finish, timeoutMs);
      const stopTimer = opts.shouldStop
        ? setInterval(() => { if (opts.shouldStop!()) finish(); }, 500)
        : undefined;
      opts.signal?.addEventListener('abort', finish, { once: true });
    });
  }

  /**
   * Called once by the bot process on startup. Registers the workers
   * that handle all scheduled tasks. Must NOT be called in Next.js.
   */
  async initialize(runFn: TaskRunFn): Promise<void> {
    this.taskRunFn = runFn;

    const boss = await getBoss();

    // Crate once-off queue (if it doesn't exist)
    await boss.createQueue(ONE_OFF_QUEUE)

    // Before any worker can pick a job up: whatever the previous process was
    // running is dead, so record it as such. Never blocks startup.
    await this.reconcileInterruptedJobs().catch((err) =>
      console.error('[Scheduler] Failed to reconcile interrupted jobs:', err),
    );
    // And from here on, periodically fail jobs this process lost track of
    // without recording a result (see leak-reaper.ts).
    startLeakReaper();

    // Initial sync of all existing task:* schedules
    await this.syncWorkers();

    // The one-off handler only hands each job off (a specialist to its slot, any
    // other run to its chat lane) and returns, so this is not a concurrency cap:
    // llm.maxConcurrentSpecialists applies in concurrency/specialist-slots.ts (#103).
    await this.registerWorker(ONE_OFF_QUEUE, runFn, ONE_OFF_WORKER_CONCURRENCY);

    // Register workflow orchestration queues
    await this.initWorkflowQueues();

    // Register history gist-indexing queues (#27)
    await this.initHistoryQueues();

    // Worker to apply schedule requests coming from the Next.js API
    await boss.createQueue(SCHEDULER_REQUEST_QUEUE);
    await boss.work(
      SCHEDULER_REQUEST_QUEUE,
      async ([job]: Job<ScheduleRequestJob>[]) => {
        if (!job) return;
        const { op, taskId, chatId, description, cronExpression, agentId } = job.data;
        if (op === 'upsert') {
          await this.upsertSchedule(taskId, chatId!, description!, cronExpression!, agentId);
        } else if (op === 'disable') {
          await this.disableSchedule(taskId);
        } else if (op === 'enable') {
          await this.enableSchedule(taskId);
        } else if (op === 'execute') {
          await this.executeNow(taskId);
        } else if (op === 'cancel') {
          const { cancellationRegistry } = await import('../agent/cancellation');
          const { updateJobStatus } = await import('../db/jobs');
          const { emitSpecialist, getSpecialistHistory } = await import('../agent/log-bus');
          const sid = job.data.specialistId;
          if (sid) {
            cancellationRegistry.cancel(sid);
            // Emit a 'cancelled' specialist event so the dashboard updates immediately.
            const existing = getSpecialistHistory().find(e => e.specialistId === sid);
            if (existing) {
              emitSpecialist({
                id: crypto.randomUUID(),
                kind: 'cancelled',
                specialistId: sid,
                parentSessionId: existing.parentSessionId,
                taskDescription: existing.taskDescription,
                result: 'Cancelled via dashboard',
                durationMs: existing.durationMs,
                timestamp: new Date().toISOString(),
                parentSpecialistId: existing.parentSpecialistId,
                agentId: existing.agentId,
              });
            }
            await updateJobStatus(sid, 'failed', undefined, 'Cancelled via dashboard');
          }
        }
      },
    );

    // Background sync to pick up new schedules created from other processes
    if (!this.syncTimer) {
      this.syncTimer = setInterval(() => {
        this.syncWorkers().catch((err) =>
          console.error('[Scheduler] Failed to sync workers from schedules:', err),
        );
      }, 30_000);
      // Allow process to exit naturally even if the timer is active
      this.syncTimer.unref?.();
    }

    console.log('[Scheduler] Initialized — workers registered and sync loop started.');
  }

  /**
   * Create or update (upsert) a scheduled task.
   * Safe to call from any process — writes to pgboss.schedule.
   */
  async scheduleTask(
    taskId: string,
    chatId: string,
    description: string,
    cronExpression: string,
    agentId?: string,
  ): Promise<void> {
    // In the bot process (where initialize() has been called), we apply the
    // schedule directly. In any other process (e.g. Next.js API), we enqueue a
    // schedule request for the bot to handle.
    if (!this.taskRunFn) {
      const boss = await getBoss();
      await boss.createQueue(SCHEDULER_REQUEST_QUEUE);
      await boss.send(SCHEDULER_REQUEST_QUEUE, {
        op: 'upsert',
        taskId,
        chatId,
        description,
        cronExpression,
        agentId,
      } satisfies ScheduleRequestJob);
      return;
    }

    await this.upsertSchedule(taskId, chatId, description, cronExpression, agentId);
  }

  private async upsertSchedule(
    taskId: string,
    chatId: string,
    description: string,
    cronExpression: string,
    agentId?: string,
  ): Promise<void> {
    const boss = await getBoss();
    const timezone = configManager.get().timezone ?? 'UTC';

    const queueName = `${TASK_QUEUE_PREFIX}${taskId}`;

    // Check if task is disabled - don't schedule if disabled
    const disabled = await isTaskDisabled(taskId);

    await boss.createQueue(queueName);

    if (!disabled) {
      await boss.schedule(queueName, cronExpression, {
        taskId,
        chatId,
        description,
        ...(agentId ? { agentId } : {}),
      } satisfies TaskData, { tz: timezone });
    } else {
      // Update the disabled record with any new metadata
      await clearDisabledTask(taskId);
      await persistDisabledTask({ taskId, chatId, description, cron: cronExpression, ...(agentId ? { agentId } : {}) });
    }

    // Ensure a worker is attached in this process
    if (this.taskRunFn) {
      await this.registerWorker(queueName, this.taskRunFn);
    }
  }

  /**
   * A restart kills every job the previous process was running (they execute
   * in-process; pg-boss only hands them over). Marks them failed and lets
   * each affected batch dispatch, so the supervisor gets a synthesis turn
   * reporting the failure instead of waiting on work nobody is doing.
   *
   * A `pending` job whose pg-boss task is still queued (created/retry) will run
   * once the worker starts, so it is left alone. Any other `pending` job was
   * already taken off the queue and handed to the in-memory chat queue, which
   * died with the process.
   */
  private async reconcileInterruptedJobs(): Promise<void> {
    const boss = await getBoss();
    const queued = await boss.findJobs<TaskData>(ONE_OFF_QUEUE);
    const stillQueued = new Set(
      queued
        .filter((job) => job.state === 'created' || job.state === 'retry')
        .map((job) => job.data?.specialistId)
        .filter((id): id is string => !!id),
    );

    const { failInterruptedJobs } = await import('../db/jobs');
    const dead = await failInterruptedJobs(stillQueued);
    if (dead.length === 0) return;
    console.warn(`[Scheduler] Marked ${dead.length} job(s) interrupted by restart as failed`);

    // Lazy: specialist-batch imports this module.
    const { notifyBatchMemberComplete } = await import('../agent/specialist-batch');
    const batched = dead.filter((j) => j.batchId);
    for (const j of batched) {
      await notifyBatchMemberComplete(j.id).catch((err) =>
        console.error(`[Scheduler] Batch dispatch after restart failed for job ${j.id}:`, err),
      );
    }
  }

  /**
   * Schedule a one-off task to run once after a delay.
   * The task is automatically deleted after execution.
   * @param delayMs Delay in milliseconds before the task runs
   */
  async scheduleOnce(
    taskId: string,
    chatId: string,
    description: string,
    delayMs: number,
    extra?: Partial<Pick<TaskData, 'threadId' | 'specialistId' | 'agentId' | 'spawningAgentId' | 'parentSpecialistId' | 'synthesis' | 'turnId' | 'specialistToolNames' | 'contextSnapshot' | 'resumeOfRunId' | 'maxSteps'>>,
  ): Promise<string | null> {
    const boss = await getBoss();
    await boss.createQueue(ONE_OFF_QUEUE);

    const delayInSeconds = Math.ceil(delayMs / 1000);
    const payload: TaskData = { taskId, chatId, description, ...extra };
    return boss.send(ONE_OFF_QUEUE, payload, { startAfter: delayInSeconds });
  }

  async unschedule(taskId: string): Promise<void> {
    const boss = await getBoss();
    const sched = taskId.startsWith(TASK_QUEUE_PREFIX) ? taskId : `${TASK_QUEUE_PREFIX}${taskId}`;
    await boss.unschedule(sched);
    await this.unscheduleTask(taskId);
  }

  /**
   * Remove a scheduled task permanently.
   * Safe to call from any process — deletes from pgboss.schedule.
   */
  async unscheduleTask(taskId: string): Promise<void> {
    const boss = await getBoss();

    const schedules = await boss.getSchedules();

    for (const schedule of schedules) {
      if (!schedule.name.startsWith(TASK_QUEUE_PREFIX)) continue;
      const data = (schedule.data ?? {}) as TaskData;
      if (data.taskId === taskId) {
        // Second argument is the schedule key, not the cron expression.
        await boss.unschedule(schedule.name, schedule.key);
      }
    }

    // Clean up persistent disabled state
    await clearDisabledTask(taskId);
  }

  /**
   * Disable a scheduled task without deleting it.
   * The task remains in the database but won't run on schedule.
   */
  async disableTask(taskId: string): Promise<void> {
    await this.disableSchedule(taskId);
  }

  private async disableSchedule(taskId: string): Promise<void> {
    const boss = await getBoss();
    const schedules = await boss.getSchedules();

    for (const schedule of schedules) {
      if (!schedule.name.startsWith(TASK_QUEUE_PREFIX)) continue;
      const data = (schedule.data ?? {}) as TaskData;
      if (data.taskId === taskId) {
        // Second argument is the schedule key, not the cron expression.
        await boss.unschedule(schedule.name, schedule.key);

        // Cancel any jobs already queued (created/retry state) that pg-boss
        // may have enqueued before unschedule took effect.
        const pendingJobs = await boss.findJobs<TaskData>(schedule.name);
        for (const job of pendingJobs) {
          if (job.state === 'created' || job.state === 'retry') {
            await boss.cancel(schedule.name, job.id);
          }
        }

        // Persist disabled state with full task metadata for later re-enable
        await persistDisabledTask({
          taskId,
          chatId: data.chatId ?? '',
          description: data.description ?? '',
          cron: schedule.cron,
          ...(data.agentId ? { agentId: data.agentId } : {}),
        });
      }
    }

    console.log(`[Scheduler] Task ${taskId} disabled.`);
  }

  /**
   * Enable a previously disabled scheduled task.
   */
  async enableTask(taskId: string): Promise<void> {
    await this.enableSchedule(taskId);
  }

  private async enableSchedule(taskId: string): Promise<void> {
    // Find the task in the disabled store
    const disabledJobs = await getDisabledTaskJobs();
    const job = disabledJobs.find((j) => j.data.taskId === taskId);

    if (!job) {
      console.error(`[Scheduler] Cannot enable task ${taskId}: not found in disabled store`);
      return;
    }

    const { chatId, description, cron, agentId } = job.data;

    // Remove from disabled store first so upsertSchedule will schedule it
    await clearDisabledTask(taskId);

    // Reschedule with original parameters
    await this.upsertSchedule(taskId, chatId, description, cron, agentId);
    console.log(`[Scheduler] Task ${taskId} enabled.`);
  }

  /**
   * Cancel a running specialist by its specialistId.
   * When called from the bot process the AbortController is signalled directly.
   * When called from Next.js the cancel request is forwarded to the bot via
   * the SCHEDULER_REQUEST_QUEUE so it can reach the in-process registry.
   */
  async cancelSpecialist(specialistId: string): Promise<void> {
    if (this.taskRunFn) {
      // We are the bot process — signal directly.
      const { cancellationRegistry } = await import('../agent/cancellation');
      const { emitSpecialist, getSpecialistHistory } = await import('../agent/log-bus');
      const { updateJobStatus } = await import('../db/jobs');
      cancellationRegistry.cancel(specialistId);

      // Emit a 'cancelled' specialist event so the dashboard updates immediately.
      const existing = getSpecialistHistory().find(e => e.specialistId === specialistId);
      if (existing) {
        emitSpecialist({
          id: crypto.randomUUID(),
          kind: 'cancelled',
          specialistId,
          parentSessionId: existing.parentSessionId,
          taskDescription: existing.taskDescription,
          result: 'Cancelled via dashboard',
          durationMs: existing.durationMs,
          timestamp: new Date().toISOString(),
          parentSpecialistId: existing.parentSpecialistId,
          agentId: existing.agentId,
        });
      }

      await updateJobStatus(specialistId, 'failed', undefined, 'Cancelled via dashboard');
      return;
    }

    // We are the Next.js process — forward to the bot via pg-boss.
    const boss = await getBoss();
    await boss.createQueue(SCHEDULER_REQUEST_QUEUE);
    await boss.send(SCHEDULER_REQUEST_QUEUE, {
      op: 'cancel',
      taskId: specialistId, // reuse taskId field for routing; specialistId is the real key
      specialistId,
    } satisfies ScheduleRequestJob);
  }

  /**
   * Execute a scheduled task immediately, bypassing the normal schedule.
   */
  async executeNow(taskId: string): Promise<void> {
    if (!this.taskRunFn) {
      const boss = await getBoss();
      await boss.createQueue(SCHEDULER_REQUEST_QUEUE);
      await boss.send(SCHEDULER_REQUEST_QUEUE, {
        op: 'execute',
        taskId,
      } satisfies ScheduleRequestJob);
      return;
    }

    // Get task details and execute immediately
    const schedules = await this.getSchedules();
    const task = schedules.find((s) => s.taskId === taskId);

    if (!task) {
      console.error(`[Scheduler] Cannot execute task ${taskId}: not found`);
      return;
    }

    const queueName = `${TASK_QUEUE_PREFIX}${taskId}`;
    const boss = await getBoss();
    await boss.createQueue(queueName);

    // Send directly to the queue for immediate execution
    await boss.send(queueName, {
      taskId,
      chatId: task.chatId,
      description: task.description,
      ...(task.agentId ? { agentId: task.agentId } : {}),
    } satisfies TaskData);

    console.log(`[Scheduler] Task ${taskId} queued for immediate execution.`);
  }

  /**
   * List all active scheduled tasks for the given chatId (or all if omitted).
   * Reads directly from pgboss.schedule.
   */
  async getSchedules(chatId?: string): Promise<ScheduleView[]> {
    const boss = await getBoss();
    const all = await boss.getSchedules();
    const timezone = configManager.get().timezone ?? 'UTC';

    const active: ScheduleView[] = all
      .filter((s) => s.name.startsWith(TASK_QUEUE_PREFIX))
      .map((s) => {
        const data = (s.data ?? {}) as TaskData;
        const taskId = data.taskId ?? '';
        return {
          taskId,
          chatId: data.chatId ?? '',
          description: data.description ?? '',
          agentId: data.agentId,
          cron: s.cron,
          nextRunAt: computeNextRun(s.cron, timezone)?.toISOString() ?? null,
          enabled: true,
        };
      });

    const disabledJobs = await getDisabledTaskJobs();
    const disabled: ScheduleView[] = disabledJobs.map((j) => ({
      taskId: j.data.taskId,
      chatId: j.data.chatId ?? '',
      description: j.data.description ?? '',
      agentId: j.data.agentId,
      cron: j.data.cron,
      nextRunAt: null,
      enabled: false,
    }));

    // Merge: disabled tasks override any active entry with the same taskId
    const activeFiltered = active.filter((a) => !disabled.some((d) => d.taskId === a.taskId));
    const merged = [...activeFiltered, ...disabled];

    return merged.filter((s) => !chatId || s.chatId === chatId);
  }

  async getOneOffTasks(chatId?: string): Promise<OneOffTaskView[]> {
    const boss = await getBoss();
    await boss.createQueue(ONE_OFF_QUEUE);
    const jobs = await boss.findJobs<TaskData>(ONE_OFF_QUEUE);

    return jobs
      .filter((job) => job.state === 'created' || job.state === 'retry' || job.state === 'active')
      .map((job) => {
        const data = (job.data ?? {}) as TaskData;
        return {
          taskId: data.taskId ?? job.id,
          chatId: data.chatId ?? '',
          description: data.description ?? '',
          agentId: data.agentId,
          runAt: job.startAfter.toISOString(),
          state: job.state,
          cancellable: job.state !== 'active' && isUserOneOff(data),
        };
      })
      .filter((t) => !chatId || t.chatId === chatId);
  }

  /**
   * Cancel a one-off task before it runs. Safe to call from any process.
   * A task the worker has already picked up is left alone (`already_running`).
   * Idempotent: cancelling an already-cancelled task reports `cancelled`.
   * @param chatId When given, only a task belonging to this chat is matched.
   */
  async cancelOneOffTask(taskId: string, chatId?: string): Promise<CancelOneOffResult> {
    const boss = await getBoss();
    await boss.createQueue(ONE_OFF_QUEUE);
    const jobs = (await boss.findJobs<TaskData>(ONE_OFF_QUEUE)).filter((job) => {
      const data = (job.data ?? {}) as TaskData;
      return (data.taskId ?? job.id) === taskId && (!chatId || data.chatId === chatId);
    });
    if (jobs.length === 0) return { state: 'not_found' };
    if (jobs.some((job) => !isUserOneOff((job.data ?? {}) as TaskData))) {
      return { state: 'not_cancellable' };
    }
    if (jobs.some((job) => job.state === 'active')) return { state: 'already_running' };

    const queued = jobs.filter((job) => job.state === 'created' || job.state === 'retry');
    if (queued.length === 0) {
      return { state: jobs.some((job) => job.state === 'cancelled') ? 'cancelled' : 'already_finished' };
    }

    let claimed = false;
    for (const job of queued) {
      await boss.cancel(ONE_OFF_QUEUE, job.id);
      // The worker may have fetched the job between findJobs and cancel. A
      // fetch stamps startedOn, so a changed value means it is running anyway.
      const [after] = await boss.findJobs<TaskData>(ONE_OFF_QUEUE, { id: job.id });
      const before = job.startedOn ? new Date(job.startedOn).getTime() : null;
      const now = after?.startedOn ? new Date(after.startedOn).getTime() : null;
      if (before !== now) claimed = true;
    }
    if (claimed) return { state: 'already_running' };

    console.log(`[Scheduler] One-off task ${taskId} cancelled.`);
    return { state: 'cancelled' };
  }

  /**
   * Send a workflow node execution job to pg-boss.
   * Safe to call from any process.
   */
  async sendWorkflowNodeJob(data: import('@/lib/workflow/engine').WorkflowNodeJobData): Promise<void> {
    const boss = await getBoss();
    await boss.createQueue(WORKFLOW_NODE_QUEUE);
    await boss.send(WORKFLOW_NODE_QUEUE, data as unknown as object, {
      singletonKey: data.runNodeId, // prevent duplicate execution on recovery
    });
  }

  /**
   * Send a workflow HITL resume job to pg-boss.
   * Safe to call from any process.
   */
  async sendWorkflowResumeJob(data: import('@/lib/workflow/engine').WorkflowResumeJobData): Promise<void> {
    const boss = await getBoss();
    await boss.createQueue(WORKFLOW_RESUME_QUEUE);
    await boss.send(WORKFLOW_RESUME_QUEUE, data as unknown as object);
  }

  /**
   * Enqueue a post-turn history gist-indexing job (#27). Safe to call from any
   * process (e.g. Telegram/email handlers). Fire-and-forget from the caller —
   * never in the response path. A short delay lets the turn's DB rows settle;
   * singletonKey de-dupes repeat enqueues for the same turn.
   */
  async sendHistoryGistJob(data: HistoryGistJob): Promise<void> {
    if (!data.turnId) return;
    const boss = await getBoss();
    await boss.createQueue(HISTORY_GIST_QUEUE);
    await boss.send(HISTORY_GIST_QUEUE, data as unknown as object, {
      singletonKey: data.turnId,
      startAfter: 15,
      retryLimit: 3,
      retryDelay: 30,
    });
  }

  /**
   * Kick off (or resume) the one-time history backfill (#27): gist-index every
   * existing conversation turn. Idempotent — already-indexed turns are skipped,
   * so it is safe to call repeatedly and safe to re-run after a mid-run restart.
   * Returns the total turn count and an up-front cost estimate.
   */
  async startHistoryBackfill(): Promise<{ total: number; estimatedLlmCalls: number }> {
    const { countIndexableTurns } = await import('../db/history-search');
    const total = await countIndexableTurns();
    const boss = await getBoss();
    await boss.createQueue(HISTORY_BACKFILL_QUEUE);
    // singletonKey ensures only one backfill chain runs at a time.
    await boss.send(
      HISTORY_BACKFILL_QUEUE,
      { cursor: null, processed: 0, total } satisfies HistoryBackfillJob as unknown as object,
      { singletonKey: 'history-backfill', retryLimit: 3, retryDelay: 30 },
    );
    console.log(`[History] Backfill queued: ~${total} turns to gist-index (one cheap-model call each).`);
    return { total, estimatedLlmCalls: total };
  }

  /**
   * Register history-indexing workers (#27). Called only from the bot process
   * inside initialize().
   */
  private async initHistoryQueues(): Promise<void> {
    const boss = await getBoss();
    await boss.createQueue(HISTORY_GIST_QUEUE);
    await boss.createQueue(HISTORY_BACKFILL_QUEUE);

    if (this.registeredQueues.has(HISTORY_GIST_QUEUE)) return;
    this.registeredQueues.add(HISTORY_GIST_QUEUE);
    this.registeredQueues.add(HISTORY_BACKFILL_QUEUE);

    // Per-turn gist worker.
    await boss.work(HISTORY_GIST_QUEUE, { localConcurrency: 2 }, async (jobs: Job[]) => {
      const job = jobs[0];
      if (!job) return;
      const data = job.data as unknown as HistoryGistJob;
      const { getTurnForIndex } = await import('../db/history-search');
      const { indexTurnGist } = await import('../memory/history');
      const turn = await getTurnForIndex(data.turnId);
      if (!turn) return; // archived or not yet written — nothing to index.
      await indexTurnGist({
        turnId: data.turnId,
        chatId: turn.chatId,
        agent: turn.agentId ?? 'default',
        scope: data.scope,
        timestamp: turn.createdAt.getTime(),
        turnText: turn.content,
      });
    });

    // Backfill worker: process one batch, then re-enqueue the next batch.
    await boss.work(HISTORY_BACKFILL_QUEUE, { localConcurrency: 1 }, async (jobs: Job[]) => {
      const job = jobs[0];
      if (!job) return;
      const data = job.data as unknown as HistoryBackfillJob;
      const { getTurnsForBackfill } = await import('../db/history-search');
      const { indexTurnGist, isTurnIndexed, inferScopeFromChatId } = await import('../memory/history');

      const cursor = data.cursor ? new Date(data.cursor) : null;
      const { turns, nextCursor } = await getTurnsForBackfill(cursor, HISTORY_BACKFILL_BATCH_SIZE);

      let processed = data.processed;
      for (const turn of turns) {
        processed++;
        if (await isTurnIndexed(turn.turnId)) continue;
        await indexTurnGist({
          turnId: turn.turnId,
          chatId: turn.chatId,
          agent: turn.agentId ?? 'default',
          scope: inferScopeFromChatId(turn.chatId),
          timestamp: turn.createdAt.getTime(),
          turnText: turn.content,
        });
      }

      if (turns.length > 0 && nextCursor) {
        await boss.send(
          HISTORY_BACKFILL_QUEUE,
          { cursor: nextCursor.toISOString(), processed, total: data.total } satisfies HistoryBackfillJob as unknown as object,
          { singletonKey: 'history-backfill', retryLimit: 3, retryDelay: 30 },
        );
        console.log(`[History] Backfill progress: ${processed}/${data.total} turns.`);
      } else {
        console.log(`[History] Backfill complete: ${processed} turns processed.`);
      }
    });

    console.log('[Scheduler] History indexing queues registered.');
  }

  /**
   * Register pg-boss workers for workflow orchestration queues.
   * Called only from the bot process (inside initialize()).
   */
  private async initWorkflowQueues(): Promise<void> {
    const boss = await getBoss();

    await boss.createQueue(WORKFLOW_NODE_QUEUE);
    await boss.createQueue(WORKFLOW_RESUME_QUEUE);

    if (this.registeredQueues.has(WORKFLOW_NODE_QUEUE)) return;
    this.registeredQueues.add(WORKFLOW_NODE_QUEUE);
    this.registeredQueues.add(WORKFLOW_RESUME_QUEUE);

    await boss.work(WORKFLOW_NODE_QUEUE, { localConcurrency: 5 }, async (jobs: Job[]) => {
      const job = jobs[0];
      if (!job) return;
      // Lazy import to avoid circular dependency at module load time
      const { workflowEngine } = await import('@/lib/workflow/engine');
      await workflowEngine.executeNode(job.data as unknown as import('@/lib/workflow/engine').WorkflowNodeJobData);
    });

    await boss.work(WORKFLOW_RESUME_QUEUE, async (jobs: Job[]) => {
      const job = jobs[0];
      if (!job) return;
      const { workflowEngine } = await import('@/lib/workflow/engine');
      await workflowEngine.executeResumeJob(job.data as unknown as import('@/lib/workflow/engine').WorkflowResumeJobData);
    });

    console.log('[Scheduler] Workflow queues registered.');
  }

  private async registerWorker(queueName: string, runFn: TaskRunFn, localConcurrency = 1): Promise<void> {
    if (this.registeredQueues.has(queueName)) return;

    const boss = await getBoss();
    this.registeredQueues.add(queueName);

    await boss.work(
      queueName,
      { localConcurrency },
      async (jobs: Job<TaskData>[]) => {
        const job = jobs[0];
        if (!job) return;
        const data = job.data;
        console.log(
          `[Scheduler] Processing job from queue "${queueName}" for chat ${data.chatId}, task ${data.taskId}`,
        );
        await runFn(data);
      },
    );

    console.log(`[Scheduler] Worker registered for queue "${queueName}".`);
  }

  private async syncWorkers(): Promise<void> {
    if (!this.taskRunFn) return;
    const boss = await getBoss();
    const schedules = await boss.getSchedules();
    const taskSchedules = schedules.filter((s) => s.name.startsWith(TASK_QUEUE_PREFIX));

    for (const schedule of taskSchedules) {
      await this.registerWorker(schedule.name, this.taskRunFn);
    }

    if (taskSchedules.length > 0) {
      /* Preventing excessive logging
      console.log(
        `[Scheduler] Synced ${taskSchedules.length} task queues from schedules table.`,
      );
      */
    }
  }
}

export const schedulerService = new SchedulerService();
