import { InlineKeyboard, InputFile } from 'grammy';
import { tool } from 'ai';
import type { ToolSet } from 'ai';
import { z } from 'zod';
import path from 'node:path';
import { llmExecutor } from '../agent';
import { addMessage, getActiveAgent } from '../db';
import { getTurnMessages } from '../db/conversation';
import { getSpecialistRun } from '../agent/orchestration-store';
import { updateJobStatus, getJobById } from '../db/jobs';
import { getRegisteredTools, getBuiltInTools, getWorkspaceDir, getSkillsSummary } from '../tools';
import { createSpecialistTools, scopeToolsByNames } from '../agent/specialist';
import { notifyBatchMemberComplete } from '../agent/specialist-batch';
import { todoManager } from '../agent/todo-manager';
import { isHarnessAgent, runHarnessSpecialist, specialistTimeoutFor } from '../agent/harness-run';
import { resolveApproval } from '../agent/hitl';
import { createChatApprover } from '../channels/approval';
import type { ApprovalCallback } from '../tools/types';
import { isChatText } from '../agent/types';
import type { Message } from '../agent/types';
import { buildTurnParts } from '../agent/turn-parts';
import { extractUsage } from '../agent/usage';
import { schedulerService } from '../scheduler';
import type { TaskData } from '../scheduler';
import { emitSpecialist } from '../agent/log-bus';
import { agentRegistry } from '../soul';
import type { SoulConfig } from '../soul';
import { IMAGE_EXTS, AUDIO_EXTS, VIDEO_EXTS } from './format';
import { enqueueForChat } from './state';
import { specialistSlots } from '../concurrency/specialist-slots';
import { isNoReply } from '../agent/no-reply';
import { sendToChat, getBot } from './send';
import { buildScheduledTaskMessage } from './scheduled-prompt';
import { buildResumeHistory, buildResumeTaskMessage, stepLimitKeyboard, stepLimitNotice } from './scheduled-resume';

/**
 * Called by the scheduler when a scheduled task or background specialist job fires.
 * Enqueued via the per-chatId queue so it never interleaves with active message processing.
 * When data.specialistId is set the job originated from spawn_specialist(background:true).
 */
export async function runScheduledTask(data: TaskData): Promise<void> {
  const { chatId, description, specialistId, agentId: taskAgentId, parentSpecialistId, synthesis: isSynthesisTurn, turnId, specialistToolNames, contextSnapshot, resumeOfRunId } = data;
  // Jobs enqueued by an older pod carry no threadId; chatId is the root-thread
  // id, so the fallback is exactly today's behaviour.
  const threadId = data.threadId ?? chatId;
  const isHeartbeat = data.taskId?.startsWith('heartbeat-') && description === '__heartbeat__';
  const activeAgent = taskAgentId ?? await getActiveAgent(chatId);

  // For specialist jobs, get maxStepsUsed from the job record
  let maxStepsOverride: number | undefined = data.maxSteps;
  // Scheduled and heartbeat runs own their todo list and background jobs (#105).
  // They overlap with the chat's user turns, and sharing the chat's list made each
  // take the other's plan for its own. A synthesis turn carries on the
  // conversation, so it keeps the chat's state. A specialist's todos are scoped by
  // its own id; it only passes its spawner's run scope on to the jobs it spawns.
  const ownRunScopeId = !specialistId && !isSynthesisTurn ? crypto.randomUUID() : undefined;
  let runScopeId = ownRunScopeId;
  // A run stopped at its step limit keeps its list for the run that resumes it (#86).
  let keepTodos = false;
  if (specialistId) {
    const job = await getJobById(specialistId);
    if (job?.maxStepsUsed) {
      maxStepsOverride = job.maxStepsUsed;
    }
    runScopeId = job?.runScopeId ?? undefined;
  }

  const runTask = async (): Promise<void> => {
    const startMs = Date.now();

    // A plain scheduled cron task runs as the main agent (no specialistId). To
    // make it visible on the Orchestration page and persist across restarts, we
    // record it as a root orchestration run using a generated id. Heartbeats are
    // excluded — they fire frequently and would bloat the run index.
    const recordCronRun = !specialistId && !isHeartbeat;
    const runId = recordCronRun ? crypto.randomUUID() : undefined;
    // A cron/synthesis run is its own conversation turn. Give it a stable turnId
    // up front so (a) the orchestration record links to the turn viewer and
    // (b) the executor keys its steps under the same id. Specialist jobs keep
    // their existing behaviour (turnId = the parent turn that spawned them).
    const runTurnId = runId ? (turnId ?? ownRunScopeId ?? crypto.randomUUID()) : undefined;
    // Conversation turn id for main-agent runs (cron + heartbeat + synthesis).
    // Generated up front so the user-side row can be written BEFORE the LLM
    // runs — otherwise the whole turn only lands in history once it finishes
    // and the chat pops into the Thought Stream fully-formed at the end.
    const convTurnId = specialistId ? undefined : (runTurnId ?? crypto.randomUUID());

    // Update job status to running (if it's a background specialist job)
    if (specialistId) {
      await updateJobStatus(specialistId, 'running').catch(console.error);
    }

    if (runId) {
      emitSpecialist({
        id: crypto.randomUUID(),
        kind: 'spawn',
        specialistId: runId,
        parentSessionId: chatId,
        taskDescription: description,
        timestamp: new Date().toISOString(),
        agentId: activeAgent === 'default' ? undefined : activeAgent,
        turnId: runTurnId,
      });
    }

    // Wrap the entire execution so any unexpected error (e.g. soul manager failure,
    // tool setup error, LLM error) is caught, reported, and never left stuck as 'running'.
    const handleError = async (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[runScheduledTask] Unhandled error:', message);
      if (specialistId) {
        await updateJobStatus(specialistId, 'failed', undefined, message).catch(console.error);
        emitSpecialist({
          id: crypto.randomUUID(),
          kind: 'error',
          specialistId,
          parentSessionId: chatId,
          taskDescription: description,
          result: message,
          durationMs: Date.now() - startMs,
          timestamp: new Date().toISOString(),
          parentSpecialistId,
          agentId: activeAgent === 'default' ? undefined : activeAgent,
          turnId,
        });
        // Notify the batch dispatcher (if this job belongs to a batch, failure is still terminal).
        notifyBatchMemberComplete(specialistId).catch(console.error);
        await sendToChat(chatId, `❌ Background task failed: ${message}`).catch(console.error);
      } else if (runId) {
        emitSpecialist({
          id: crypto.randomUUID(),
          kind: 'error',
          specialistId: runId,
          parentSessionId: chatId,
          taskDescription: description,
          result: message,
          durationMs: Date.now() - startMs,
          timestamp: new Date().toISOString(),
          agentId: activeAgent === 'default' ? undefined : activeAgent,
          turnId: runTurnId,
        });
        // A scheduled run may stay silent when all is well (#95), so a crash has
        // to be told apart from that in the chat, not only on the dashboard.
        if (!isSynthesisTurn) {
          await sendToChat(chatId, `❌ Scheduled task failed: ${message}`).catch(console.error);
        }
      }
    };

    // Scheduled and heartbeat runs auto-approve every tool: nobody is waiting on
    // them. A background specialist was spawned from a conversation, so its
    // dangerous tools are put to that chat, as they would be in the foreground
    // (#70): the Telegram keyboard, or skipped where the channel can't ask.
    const autoApprove = (approvalId: string): Promise<void> => {
      setImmediate(() => resolveApproval(approvalId, true));
      return Promise.resolve();
    };
    const sendApprovalRequest: ApprovalCallback = specialistId ? createChatApprover(chatId) : autoApprove;

    let scheduledAgentCfg: SoulConfig;
    let builtInTools: ToolSet, mcpTools: ToolSet, skillsSummary: string;
    try {
      if (!agentRegistry.agentExists(activeAgent)) {
        const available = agentRegistry.listAgents().map((a) => a.id);
        throw new Error(
          `Agent "${activeAgent}" not found.${available.length ? ` Available agents: ${available.join(', ')}.` : ' No agents are configured.'}`
        );
      }
      scheduledAgentCfg = agentRegistry.getSoulManager(activeAgent).getConfig();
      [builtInTools, mcpTools, skillsSummary] = await Promise.all([
        Promise.resolve(getBuiltInTools({
          sendApprovalRequest,
          chatId: chatId,
          memoryScope: 'private',
          agentId: activeAgent,
          toolProfile: scheduledAgentCfg.toolProfile,
          sendMessage: sendToChat,
          allowedSkills: scheduledAgentCfg.allowedSkills ?? null,
          allowedWorkflows: scheduledAgentCfg.allowedWorkflows ?? null,
          allowedSubAgents: scheduledAgentCfg.allowedSubAgents ?? null,
          // Background specialists get their own isolated todo list (keyed by
          // specialistId) so two specialists in the same chat, or a specialist
          // and the main agent, never clobber each other's todos — mirrors the
          // scoping executeSpecialist applies for the sync/inline spawn path.
          // A scheduled run's list is its own as well (#105).
          todoScopeId: specialistId ?? ownRunScopeId,
        })),
        getRegisteredTools({ sendApprovalRequest }),
        getSkillsSummary(),
      ]);
    } catch (err) {
      await handleError(err);
      return;
    }

    // Build a bot-API-based send_file since there is no Grammy ctx in automated runs
    const bot = getBot();
    const send_file = bot
      ? tool({
          description:
            'Send a local file to the current Telegram chat. ' +
            'Images (.jpg/.jpeg/.png/.gif/.webp) are displayed inline as photos. ' +
            'Audio (.mp3/.ogg/.wav/.m4a/.flac/.aac/.opus) is playable inline. ' +
            'Video (.mp4/.mov/.mkv/.webm) is playable inline. ' +
            'All other formats are sent as downloadable documents.',
          inputSchema: z.object({
            path: z.string().describe('Absolute path to the local file to send'),
            caption: z.string().optional().describe('Optional caption shown below the file'),
          }),
          execute: async (input: { path: string; caption?: string }) => {
            const ext = path.extname(input.path).toLowerCase();
            const file = new InputFile(input.path);
            const opts = input.caption ? { caption: input.caption } : {};
            try {
              if (IMAGE_EXTS.has(ext)) {
                await bot.api.sendPhoto(chatId, file, opts);
              } else if (AUDIO_EXTS.has(ext)) {
                await bot.api.sendAudio(chatId, file, opts);
              } else if (VIDEO_EXTS.has(ext)) {
                await bot.api.sendVideo(chatId, file, opts);
              } else {
                await bot.api.sendDocument(chatId, file, opts);
              }
              return `File sent: ${input.path}`;
            } catch (err) {
              return `Failed to send file: ${err instanceof Error ? err.message : String(err)}`;
            }
          },
        })
      : undefined;

    const allBaseTools: ToolSet = { ...builtInTools, ...mcpTools, ...(send_file ? { send_file } : {}) };
    // Background specialists are stateless: memory/history tools are ALWAYS
    // stripped (see SPECIALIST_DENIED_TOOLS). Plain scheduled/heartbeat tasks
    // (no specialistId) keep the full tool surface — they aren't running as
    // sub-agents.
    const baseTools: ToolSet =
      specialistId && specialistToolNames?.length
        ? scopeToolsByNames(allBaseTools, specialistToolNames)
        : specialistId
          ? scopeToolsByNames(allBaseTools, undefined)
          : allBaseTools;

    // A background specialist whose own agent may spawn sub-agents gets the
    // spawn_specialist and await_specialists tools at depth=1. createSpecialistTools
    // returns await_specialists only when currentSpecialistId is set, enabling
    // the fork-and-wait pattern without chat-queue deadlocks.
    //
    // The gate is the running agent's own permission, nothing else. It used to
    // also pass whenever `spawningAgentId` was set, which is every specialist
    // the supervisor starts, so any specialist got both tools and the
    // fork-and-wait prompt, and the spawn was only refused when it ran.
    const agentConfig = scheduledAgentCfg;
    const canSpawn = !!(agentConfig.canSpawnSubAgents && agentConfig.allowedSubAgents?.length);
    // Pass activeAgent (mozart) as the spawningAgentId so that permission checks
    // for sub-agent spawning use mozart's own config, not the config of whoever
    // originally spawned mozart.
    const tools: ToolSet = canSpawn
      ? { ...baseTools, ...createSpecialistTools(1, baseTools, chatId, activeAgent, specialistId, undefined, turnId, undefined, sendApprovalRequest, runScopeId) }
      : baseTools;

    // A resumed scheduled run (#86) picks up from the run that stopped at its
    // step limit: that run's stored turn, tool calls included, is its history.
    let history: Message[] = [];
    if (resumeOfRunId && !specialistId) {
      const prevRun = await getSpecialistRun(resumeOfRunId).catch(() => null);
      if (prevRun?.turnId) {
        history = buildResumeHistory(await getTurnMessages(prevRun.turnId).catch(() => []));
        // The stopped run's scope is its turn id; take its todo list over.
        if (ownRunScopeId) todoManager.move(prevRun.turnId, ownRunScopeId);
      }
    }

    // Specialist context is split out (typed `contextSnapshot` on TaskData) so the
    // worker can deliver it to the model as `## Context from Supervisor` rather
    // than embedding it into the task text. Cron tasks have no snapshot; the
    // optional `description` is the entire task.
    let taskMessage: string;
    if (isHeartbeat) {
      const sm = agentRegistry.getSoulManager(activeAgent);
      const checklist = sm.getHeartbeatContent().trim();
      const body = checklist
        ? `Review this checklist:\n\n${checklist}`
        : 'Perform a general status check.';
      taskMessage =
        `[Heartbeat Check-In]\n\n${body}\n\n` +
        `If everything is nominal and nothing needs attention, respond with exactly: HEARTBEAT_OK\n` +
        `Otherwise, report your findings concisely.`;
    } else if (specialistId) {
      // Background specialist: task text is the description (already
      // pre-supplied by the supervisor's `task_description` argument);
      // supervisor context is passed separately via `supervisorContext` so the
      // LLMExecutor can render it as `## Context from Supervisor` instead of
      // mixing it into the task body.
      taskMessage = description;
    } else if (resumeOfRunId) {
      taskMessage = buildResumeTaskMessage(description);
    } else {
      taskMessage = buildScheduledTaskMessage(description);
    }

    const messages: Message[] = [
      ...history,
      { role: 'user', content: taskMessage },
    ];

    const skillsContext = skillsSummary
      ? `\n\nAvailable skills (use skill_get to read full instructions before running):\n${skillsSummary}`
      : '\n\nNo skills saved yet.';

    // Persist the user-side row before the LLM runs so the chat shows up
    // immediately, same as the interactive channels. Background specialists are
    // excluded: their history rows are written by the batch dispatcher.
    if (!specialistId) {
      await addMessage(chatId, threadId, 0, 'user', taskMessage, activeAgent, undefined, convTurnId).catch(console.error);
    }

    let response;
    try {
      // Background specialists run in stateless-specialist mode: no Core Memory
      // injection, no automatic RAG retrieval, memory tools stripped downstream.
      // The supervisor's `contextSnapshot` is delivered separately so the model
      // can distinguish it from the task body.
      const isStatelessSpecialist = !!specialistId;
      if (isStatelessSpecialist && isHarnessAgent(activeAgent)) {
        // Harness-backed agent (#68): the task runs in pi. Its result, an
        // AbortError on cancel and any error take the same branches below as
        // the native run's. This path has no outer timeout race, so the run
        // gets the agent's timeout itself.
        const result = await runHarnessSpecialist({
          agentId: activeAgent,
          specialistId,
          threadId,
          taskDescription: harnessTask(description, contextSnapshot),
          contextSnapshot: contextSnapshot ?? '',
          timeoutMs: specialistTimeoutFor(activeAgent),
          sendApprovalRequest,
        });
        response = { type: 'text' as const, text: result.text, provider: result.modelUsed };
      } else {
        response = await llmExecutor.chat({
          messages,
          context: `Telegram chat_id: ${chatId}. Agent workspace: ${getWorkspaceDir()}. This is an automated run — no user is waiting. Complete the task and send a concise summary, unless the message says how else to reply.${skillsContext}`,
          memoryScope: 'private',
          chatId,
          threadId,
          tools,
          agentId: activeAgent,
          maxSteps: maxStepsOverride,
          specialistId,
          orchestrationRunId: runId,
          runScopeId,
          turnId: runTurnId ?? convTurnId,
          statelessSpecialist: isStatelessSpecialist,
          // A pi agent's run (#93) is gated as the native tools are: cron and heartbeat approve.
          sendApprovalRequest,
          ...(isStatelessSpecialist && contextSnapshot ? { supervisorContext: contextSnapshot } : {}),
        });
      }
    } catch (err) {
      // AbortError means cancel was requested — the cancellation path already emitted the
      // 'cancelled' specialist event and updated the DB, so don't overwrite with an error.
      // Still notify the batch dispatcher: a cancelled member is terminal and must not
      // leave the batch stuck in 'pending' forever.
      if (err instanceof Error && err.name === 'AbortError') {
        if (specialistId) {
          notifyBatchMemberComplete(specialistId).catch(console.error);
        }
        return;
      }
      await handleError(err);
      return;
    }

    if (!isChatText(response) || !response.text.trim()) {
      // Job produced no text — mark it completed so it doesn't stay stuck as 'running'
      if (specialistId) {
        await updateJobStatus(specialistId, 'completed', '(no output)').catch(console.error);
        emitSpecialist({
          id: crypto.randomUUID(),
          kind: 'complete',
          specialistId,
          parentSessionId: chatId,
          taskDescription: description,
          result: '(no output)',
          durationMs: Date.now() - startMs,
          timestamp: new Date().toISOString(),
          parentSpecialistId,
          agentId: activeAgent === 'default' ? undefined : activeAgent,
          modelUsed: isChatText(response) ? response.provider : undefined,
          turnId,
        });
        notifyBatchMemberComplete(specialistId).catch(console.error);
      } else if (runId) {
        emitSpecialist({
          id: crypto.randomUUID(),
          kind: 'complete',
          specialistId: runId,
          parentSessionId: chatId,
          taskDescription: description,
          result: '(no output)',
          durationMs: Date.now() - startMs,
          timestamp: new Date().toISOString(),
          agentId: activeAgent === 'default' ? undefined : activeAgent,
          modelUsed: isChatText(response) ? response.provider : undefined,
          turnId: runTurnId,
        });
      }
      return;
    }

    const replyText = response.text.trim();

    // Suppress heartbeat message when agent reports nothing to do
    if (isHeartbeat && replyText === 'HEARTBEAT_OK') return;

    const hitMaxSteps = response.hitMaxSteps ?? false;
    const maxStepsUsed = response.maxStepsUsed;

    if (specialistId) {
      if (hitMaxSteps) {
        // Emit max_steps event
        emitSpecialist({
          id: crypto.randomUUID(),
          kind: 'max_steps',
          specialistId,
          parentSessionId: chatId,
          taskDescription: description,
          result: replyText.slice(0, 2_000),
          durationMs: Date.now() - startMs,
          maxStepsUsed,
          canResume: true,
          timestamp: new Date().toISOString(),
          parentSpecialistId,
          agentId: activeAgent === 'default' ? undefined : activeAgent,
          modelUsed: response.provider,
          turnId,
        });

        // Update job status in DB
        await updateJobStatus(specialistId, 'max_steps_reached', replyText.slice(0, 5_000), undefined, maxStepsUsed);

        // Re-read batchId (stamped after dispatch, before completion).
        const jobForBatch = await getJobById(specialistId);
        if (jobForBatch?.batchId) {
          // Batched: treat as terminal so the dispatcher can synthesize all results.
          notifyBatchMemberComplete(specialistId).catch(console.error);
        } else {
          // Standalone: offer per-specialist resume keyboard.
          const keyboard = new InlineKeyboard()
            .text(`Resume with ${maxStepsUsed ?? 15} more steps`, `resume_${specialistId}`)
            .row()
            .text('Resume with 30 more steps', `resume_${specialistId}_30`)
            .row()
            .text('Resume with 50 more steps', `resume_${specialistId}_50`)
            .row()
            .text('Close task', `close_${specialistId}`);
          await sendToChat(chatId, `${replyText}\n\n⏸️ This task hit the step limit. Would you like to resume it?`, { reply_markup: keyboard });
        }
      } else {
        emitSpecialist({
          id: crypto.randomUUID(),
          kind: 'complete',
          specialistId,
          parentSessionId: chatId,
          taskDescription: description,
          result: replyText.slice(0, 2_000),
          durationMs: Date.now() - startMs,
          timestamp: new Date().toISOString(),
          parentSpecialistId,
          agentId: activeAgent === 'default' ? undefined : activeAgent,
          modelUsed: response.provider,
          turnId,
        });
        await updateJobStatus(specialistId, 'completed', replyText.slice(0, 5_000));
        // Delivery is handled by the batch dispatcher (direct or synthesis).
        notifyBatchMemberComplete(specialistId).catch(console.error);
      }
    } else {
      if (hitMaxSteps) {
        if (runId) {
          keepTodos = true;
          // canResume is false: cron runs have no DB job record, so the
          // dashboard's Resume button (which calls /api/specialist/resume) must
          // not be offered. They resume from the Telegram keyboard below (#86).
          emitSpecialist({
            id: crypto.randomUUID(),
            kind: 'max_steps',
            specialistId: runId,
            parentSessionId: chatId,
            taskDescription: description,
            result: replyText.slice(0, 2_000),
            durationMs: Date.now() - startMs,
            maxStepsUsed,
            canResume: false,
            timestamp: new Date().toISOString(),
            agentId: activeAgent === 'default' ? undefined : activeAgent,
            modelUsed: response.provider,
            turnId: runTurnId,
          });
        }

        // Resume replays this run's stored turn (#86), so it's offered only when
        // the run has an orchestration record; heartbeats don't.
        await sendToChat(chatId, `${replyText}\n\n${stepLimitNotice(!!runId)}`, {
          reply_markup: stepLimitKeyboard(runId, maxStepsUsed),
        });
      } else {
        if (runId) {
          emitSpecialist({
            id: crypto.randomUUID(),
            kind: 'complete',
            specialistId: runId,
            parentSessionId: chatId,
            taskDescription: description,
            result: replyText.slice(0, 2_000),
            durationMs: Date.now() - startMs,
            timestamp: new Date().toISOString(),
            agentId: activeAgent === 'default' ? undefined : activeAgent,
            modelUsed: response.provider,
            turnId: runTurnId,
          });
        }

        if (!isHeartbeat && isNoReply(replyText)) {
          // Post nothing: the spawning turn's reply already covered these results
          // (#101), or the scheduled task asked for quiet in this case (#95). The
          // run is still stored below, so history and the dashboard show it.
          console.log(`[runScheduledTask] ${isSynthesisTurn ? 'Synthesis turn' : `Scheduled task ${data.taskId}`} for chat ${chatId} had nothing to report; no reply sent.`);
        } else {
          await sendToChat(chatId, isHeartbeat
            ? `💓 **Heartbeat**\n\n${replyText}`
            : isSynthesisTurn
              ? replyText
              : `⏰ **Scheduled task complete**\n\n${replyText}`);
        }
      }
    }

    // Persist result to conversation history.
    // Batched agent-spawned specialists are persisted by the batch dispatcher instead.
    if (!specialistId) {
      const jobTurnId = (isChatText(response) ? response.turnId : undefined) ?? convTurnId;
      addMessage(chatId, threadId, 0, 'assistant', replyText, activeAgent, {
        ...extractUsage(response.result?.totalUsage ?? response.result?.usage),
        model: response.provider,
      }, jobTurnId, isChatText(response) ? buildTurnParts(response.responseMessages) : undefined).catch(console.error);

      // Async history gist indexing (#27) — out of the response path.
      if (jobTurnId) {
        schedulerService
          .sendHistoryGistJob({ turnId: jobTurnId, scope: 'private' })
          .catch((err) => console.error('[History] Failed to enqueue gist job:', err));
      }
    }
  };

  if (specialistId) {
    // A background specialist is stateless and never writes the transcript, so
    // it doesn't take the chat's lane (#103). Holding it there ran one chat's
    // specialists one at a time, and deadlocked any turn on the same lane (an
    // embed turn) that waited for its own specialist. It takes a process-wide
    // slot instead, which is where llm.maxConcurrentSpecialists applies.
    void specialistSlots().run(async () => {
      try {
        // It may have waited for a slot: don't run a job that was cancelled
        // (dashboard) or failed (leak reaper) meanwhile.
        const job = await getJobById(specialistId).catch(() => undefined);
        if (job && job.status !== 'pending' && job.status !== 'running') {
          console.log(`[runScheduledTask] Specialist ${specialistId} is already ${job.status}; not running it.`);
          return;
        }
        await runTask();
      } finally {
        // A background specialist's todo list is scoped to its id; drop it with
        // the run so {specialistId}.json files don't pile up in the workspace.
        // Mirrors executeSpecialist's cleanup on the inline path.
        todoManager.clear(specialistId);
      }
    }).catch((err) => console.error(`[runScheduledTask] Specialist ${specialistId} failed:`, err));
    return;
  }

  // Scheduled, heartbeat and synthesis turns read and write the transcript:
  // they keep the chat's default lane.
  enqueueForChat(chatId, async () => {
    try {
      await runTask();
    } finally {
      if (ownRunScopeId && !keepTodos) todoManager.clear(ownRunScopeId);
    }
  });
}

/**
 * The bare task of a background specialist job. spawn_specialist enqueues the task with the
 * supervisor's context appended (`<task>\n\nContext:\n<snapshot>`, for the job record), and
 * the context separately; the harness prompt carries the context, so it is taken off here.
 */
function harnessTask(description: string, contextSnapshot: string | undefined): string {
  const suffix = contextSnapshot ? `\n\nContext:\n${contextSnapshot}` : '';
  return suffix && description.endsWith(suffix) ? description.slice(0, -suffix.length) : description;
}
