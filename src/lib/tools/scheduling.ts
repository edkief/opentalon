import { tool } from 'ai';
import { z } from 'zod';
import type { ToolSet } from 'ai';
import { schedulerService, TASK_QUEUE_PREFIX } from '../scheduler';
import { agentRegistry } from '../soul';

/**
 * Returns scheduling tools scoped to the given chatId.
 * Only included when a chatId is available.
 */
export function getSchedulingTools(chatId: string): ToolSet {
  return {
    schedule_task: tool({
      description:
        'Create a new scheduled task that will run automatically on a cron schedule. ' +
        'The agent will be invoked with your description at each scheduled time. ' +
        'Use standard 5-field cron syntax: "minute hour day-of-month month day-of-week". ' +
        'Examples: "0 9 * * 1-5" (9am weekdays), "0 8 * * *" (8am daily), "*/30 * * * *" (every 30 min).',
      inputSchema: z.object({
        description: z
          .string()
          .describe(
            'Natural language description of what the agent should do when this task runs. ' +
              'Be specific and self-contained, e.g. "Fetch the latest Bitcoin price and send a summary". ' +
              'It always reports back to the chat, unless the description says when to stay quiet, ' +
              'e.g. "Check the backup and only message me if it failed".',
          ),
        cron_expression: z
          .string()
          .describe(
            'Standard 5-field cron expression. Example: "0 9 * * 1-5" for 9am on weekdays.',
          ),
        agent: z
          .string()
          .optional()
          .describe(
            'The agent to use for this scheduled task. If not specified, uses the chat\'s active agent. ' +
              'Use list_specialists to see available agents.',
          ),
      }),
      execute: async (input: { description: string; cron_expression: string; agent?: string }) => {
        if (input.agent && !agentRegistry.agentExists(input.agent)) {
          const available = agentRegistry.listAgents().map((p) => p.id).join(', ');
          return JSON.stringify({
            error: `Agent "${input.agent}" not found. Available agents: ${available || 'none'}`,
          });
        }
        const taskId = crypto.randomUUID();
        await schedulerService.scheduleTask(taskId, chatId, input.description, input.cron_expression, input.agent);
        const schedules = await schedulerService.getSchedules(chatId);
        const created = schedules.find((s) => s.taskId === taskId);
        return JSON.stringify({
          taskId,
          description: input.description,
          cron: input.cron_expression,
          agent: input.agent ?? null,
          nextRunAt: created?.nextRunAt ?? null,
          message: `Scheduled task created (ID: ${taskId}). Next run: ${created?.nextRunAt ?? 'unknown'}.`,
        });
      },
    }),

    list_scheduled_tasks: tool({
      description:
        'List all scheduled tasks for this chat: recurring (cron) tasks with their next run time, ' +
        'and pending one-off tasks with the time they will run.',
      inputSchema: z.object({}),
      execute: async () => {
        const tasks = await schedulerService.getSchedules(chatId);
        // Queued user-scheduled one-offs only — background specialist jobs share
        // the queue but are not something the agent scheduled or can delete here.
        const oneOffs = (await schedulerService.getOneOffTasks(chatId)).filter((t) => t.cancellable);
        if (tasks.length === 0 && oneOffs.length === 0) return 'No scheduled tasks found for this chat.';
        return JSON.stringify(
          [
            ...tasks.map((t) => ({
              taskId: t.taskId,
              type: 'recurring',
              description: t.description,
              agent: t.agentId ?? null,
              cron: t.cron,
              nextRunAt: t.nextRunAt,
              enabled: t.enabled,
            })),
            ...oneOffs.map((t) => ({
              taskId: t.taskId,
              type: 'once',
              description: t.description,
              agent: t.agentId ?? null,
              runAt: t.runAt,
              state: t.state,
            })),
          ],
          null,
          2,
        );
      },
    }),

    schedule_once: tool({
      description:
        'Schedule a one-off task to run once after a specified delay. ' +
        'The task runs once and is then automatically deleted. ' +
        'Use this for "remind me in X minutes" type requests.',
      inputSchema: z.object({
        description: z
          .string()
          .describe(
            'What the agent should do when the task runs. ' +
              'Be specific and self-contained, e.g. "Remind me to take my medication". ' +
              'It always reports back to the chat, unless the description says when to stay quiet, ' +
              'e.g. "Check the backup and only message me if it failed".',
          ),
        delay_minutes: z
          .number()
          .int()
          .positive()
          .describe('Delay in minutes before the task runs (e.g. 5 for 5 minutes).'),
        agent: z
          .string()
          .optional()
          .describe(
            'The agent to use for this task. If not specified, uses the chat\'s active agent. ' +
              'Use list_specialists to see available agents.',
          ),
      }),
      execute: async (input: { description: string; delay_minutes: number; agent?: string }) => {
        if (input.agent && !agentRegistry.agentExists(input.agent)) {
          const available = agentRegistry.listAgents().map((p) => p.id).join(', ');
          return JSON.stringify({
            error: `Agent "${input.agent}" not found. Available agents: ${available || 'none'}`,
          });
        }
        const taskId = crypto.randomUUID();
        const delayMs = input.delay_minutes * 60 * 1000;
        await schedulerService.scheduleOnce(taskId, chatId, input.description, delayMs, {
          agentId: input.agent,
        });
        const runAt = new Date(Date.now() + delayMs).toISOString();
        return JSON.stringify({
          taskId,
          description: input.description,
          delayMinutes: input.delay_minutes,
          agent: input.agent ?? null,
          runAt,
          message: `One-off task scheduled (ID: ${taskId}). Will run at: ${runAt}`,
        });
      },
    }),

    delete_scheduled_task: tool({
      description:
        'Delete a scheduled task permanently by its ID. Works for recurring (cron) tasks and for ' +
        'one-off tasks that have not started yet; a one-off task that is already running cannot be cancelled.',
      inputSchema: z.object({
        task_id: z.string().describe('The task ID to delete (from list_scheduled_tasks or schedule_once)'),
      }),
      execute: async (input: { task_id: string }) => {
        const taskId = input.task_id.startsWith(TASK_QUEUE_PREFIX)
          ? input.task_id.slice(TASK_QUEUE_PREFIX.length)
          : input.task_id;

        const recurring = (await schedulerService.getSchedules(chatId)).some((t) => t.taskId === taskId);
        if (recurring) {
          await schedulerService.unschedule(taskId);
          return `Scheduled task ${taskId} deleted.`;
        }

        const { state } = await schedulerService.cancelOneOffTask(taskId, chatId);
        switch (state) {
          case 'cancelled':
            return `One-off task ${taskId} cancelled. It will not run.`;
          case 'already_running':
            return JSON.stringify({ error: `One-off task ${taskId} is already running and cannot be cancelled.` });
          case 'already_finished':
            return JSON.stringify({ error: `One-off task ${taskId} has already run.` });
          case 'not_cancellable':
            return JSON.stringify({ error: `Task ${taskId} is a background specialist job, not a scheduled task.` });
          default:
            return JSON.stringify({ error: `Task ${taskId} not found. Nothing was deleted.` });
        }
      },
    }),

    enable_scheduled_task: tool({
      description: 'Enable a previously disabled scheduled task. The task will resume running on its schedule.',
      inputSchema: z.object({
        task_id: z.string().describe('The task ID to enable (from list_scheduled_tasks)'),
      }),
      execute: async (input: { task_id: string }) => {
        const all = await schedulerService.getSchedules(chatId);
        const task = all.find((t) => t.taskId === input.task_id);
        if (!task) {
          return JSON.stringify({ error: `Task ${input.task_id} not found` });
        }
        await schedulerService.enableTask(input.task_id);
        return JSON.stringify({
          ok: true,
          message: `Scheduled task ${input.task_id} enabled. It will run on its next scheduled time.`,
        });
      },
    }),

    disable_scheduled_task: tool({
      description: 'Disable a scheduled task without deleting it. The task remains but won\'t run on schedule.',
      inputSchema: z.object({
        task_id: z.string().describe('The task ID to disable (from list_scheduled_tasks)'),
      }),
      execute: async (input: { task_id: string }) => {
        const all = await schedulerService.getSchedules(chatId);
        const task = all.find((t) => t.taskId === input.task_id);
        if (!task) {
          return JSON.stringify({ error: `Task ${input.task_id} not found` });
        }
        await schedulerService.disableTask(input.task_id);
        return JSON.stringify({
          ok: true,
          message: `Scheduled task ${input.task_id} disabled. Use enable_scheduled_task to resume it.`,
        });
      },
    }),

    execute_scheduled_task_now: tool({
      description: 'Execute a scheduled task immediately, bypassing its normal schedule.',
      inputSchema: z.object({
        task_id: z.string().describe('The task ID to execute (from list_scheduled_tasks)'),
      }),
      execute: async (input: { task_id: string }) => {
        const all = await schedulerService.getSchedules(chatId);
        const task = all.find((t) => t.taskId === input.task_id);
        if (!task) {
          return JSON.stringify({ error: `Task ${input.task_id} not found` });
        }
        await schedulerService.executeNow(input.task_id);
        return JSON.stringify({
          ok: true,
          message: `Scheduled task ${input.task_id} queued for immediate execution.`,
        });
      },
    }),
  };
}
