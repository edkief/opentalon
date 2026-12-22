import { generateText, stepCountIs, APICallError } from 'ai';
import type { LanguageModel, ModelMessage } from 'ai';
import { agentRegistry } from '../soul';
import { configManager } from '../config';
import { memoryManager } from './memory-manager';
import { wrapModelWithToolCompression } from './middleware';
import type { Message, ChatOptions, ChatResponse, ExecutorConfig, StepView, GenerationResult } from './types';
import { emitStep, emitTurn, mapStepToolResults } from './log-bus';
import { runAuxPass } from './aux-pass';
import type { AuxPhase } from './aux-pass';
import { extractUsage } from './usage';
import { runStreamedGeneration } from './streamed-step';
import { raceAbort } from './abort-race';
import { prependToUserContent, toModelMessages } from './turn-parts';
import { DEFAULT_KEEP_RECENT_TOKENS, nextPromptTokens, triggerTokensFor, type CompactionBasis } from './compaction-plan';
import { setRagContext, consumeRagContext } from './rag-store';
import { retrieveContext } from '../memory';
import { resolveModelList, parseModelString, resolveAuxModel } from './model-resolver';
import type { ResolvedModel } from './model-resolver';
import { todoManager } from './todo-manager';
import { buildVolatileSystem, openTurnState, withTurnState } from './volatile-system';
import { createTurnNotes } from './turn-notes';
import { createTurnDeliveries, truncateSpecialistResult } from './turn-deliveries';
import { SPECIALIST_RESULT_CONTRACT } from './result-contract';
import { listSkills } from '../tools';
import { db } from '../db';
import { workflows as workflowsTable } from '../db/schema';
import { ne, inArray } from 'drizzle-orm';
import { cancellationRegistry, turnCancellation } from './cancellation';
import { getRunningJobsForChat } from '../db/jobs';
import { makeReplaceFinalResponseTool } from '../tools/finalise';
import { schedulerService } from '../scheduler';
import { buildAttributionReport, countTokensAnthropic, formatAttributionTable } from './context-attribution';
import { logger } from '../telemetry';
import {
  createDeferredToolControls,
  formatDeferredToolFamilyDirectory,
  initialActiveTools,
} from '../tools/deferred';
import { createLoopBreaker, withLoopBreaker } from '../tools/loop-breaker';
import { isHarnessAgent, runHarnessChat } from './harness-run';

/**
 * Strip thinking/reasoning tokens that some models emit.
 * Handles: <think>...</think>, <thinking>...</thinking>, <reflection>...</reflection>,
 * and <reasoning>...</reasoning> — all case-insensitive, including multi-line blocks.
 */
function stripThinkingTokens(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/<reflection>[\s\S]*?<\/reflection>/gi, '')
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
    // A model cut off mid-block (hit the token limit while "thinking") leaves
    // an unterminated opening tag with no matching close — the rules above
    // never match it, leaking the entire partial block to the user. Strip
    // from the last unterminated opening tag to end-of-string.
    .replace(/<(?:think|thinking|reflection|reasoning)>[\s\S]*$/gi, '')
    .trim();
}

/**
 * Classifies a generation failure so the fallback loop can short-circuit
 * provably deterministic failures instead of hopping to N more models with
 * the same full-context cost and a guaranteed identical error:
 *   - rate-limited/overloaded (429/529): the AI SDK already retries these
 *     internally (see `maxRetries` in genArgs); if it still surfaces, it's
 *     worth noting but not worth skipping other providers over.
 *   - non-retryable + 400/401/403 (bad request, auth failure, forbidden):
 *     will fail identically on every other model from the *same provider*
 *     (bad API key, content policy, malformed replayed history) — skip
 *     remaining same-provider fallbacks. Different providers may still work
 *     (e.g. a key that's only bad for one provider), so this never skips ALL
 *     fallbacks, only same-provider ones.
 * Conservative by default: anything else still falls back as before.
 */
function classifyError(err: unknown): { message: string; tag?: string; skipSameProvider: boolean } {
  const message = err instanceof Error ? err.message : String(err);
  if (APICallError.isInstance(err)) {
    const status = err.statusCode;
    if (status === 429 || status === 529) {
      return { message, tag: 'rate-limited', skipSameProvider: false };
    }
    if (err.isRetryable === false && (status === 400 || status === 401 || status === 403)) {
      const tag = status === 401 ? 'auth failure' : status === 403 ? 'forbidden' : 'invalid request';
      return { message, tag, skipSameProvider: true };
    }
  }
  return { message, skipSameProvider: false };
}

function normalizeReasoning(rawReasoning: unknown): string | undefined {
  if (rawReasoning == null) return undefined;

  let result: string | undefined;

  if (typeof rawReasoning === 'string') {
    result = rawReasoning.trim() || undefined;
  } else if (typeof rawReasoning === 'object') {
    if (Array.isArray(rawReasoning)) {
      // step.reasoning in ai@6 is always Array<ReasoningPart> — each item is
      // {type:'reasoning', text:string} or {type:'redacted_thinking'/'redacted', data:...}.
      // Use step.reasoningText (the pre-joined string) when the array is non-empty but
      // every item maps to empty (all redacted), falling back item-by-item.
      const parts = rawReasoning
        .map((item) => {
          if (item == null || typeof item !== 'object') return String(item).trim();
          const r = item as Record<string, unknown>;
          if (typeof r.text === 'string') return r.text.trim();
          if (typeof r.content === 'string') return r.content.trim();
          if (typeof r.value === 'string') return r.value.trim();
          // Redacted thinking blocks have no displayable text — skip them
          if (r.type === 'redacted' || r.type === 'redacted_thinking') return '';
          return JSON.stringify(r);
        })
        .filter(Boolean);
      result = parts.length > 0 ? parts.join('\n') : undefined;
    } else {
      const r = rawReasoning as Record<string, unknown>;
      if (typeof r.text === 'string') result = r.text.trim() || undefined;
      else if (typeof r.content === 'string') result = r.content.trim() || undefined;
      else if (typeof r.value === 'string') result = r.value.trim() || undefined;
      else result = JSON.stringify(r, null, 2) || undefined;
    }
  } else {
    result = String(rawReasoning).trim() || undefined;
  }

  // Final safety: reject any value that is clearly a stringified object reference
  // (produced by old String(array) coercion before this function existed).
  if (!result || result === '[object Object]') return undefined;
  return result;
}

export class LLMExecutor {
  private config: ExecutorConfig;

  constructor(config: ExecutorConfig = {}) {
    this.config = config;
  }

  /**
   * Builds the system prompt: identity, soul, core memory, per-turn context,
   * framework instructions, tools environment, and agents/skills/workflows
   * lists. Byte-identical across every step of a turn (main/finalise/todo-check)
   * and across turns until the agent's config or Core Memory changes, because
   * provider prompt caches key on it. Date/time, todos and running specialists
   * change step to step: they belong in the turn state (./volatile-system),
   * never here (#107).
   */
  async getSystemPrompt(context: string = '', agentId: string = 'default', statelessSpecialist: boolean = false): Promise<string> {
    const sm = agentRegistry.getSoulManager(agentId);
    const agentConfig = sm.getConfig();
    const agentContent = sm.getContent();

    // Stateless specialists receive no Core Memory — the supervisor is
    // responsible for handing relevant excerpts via `supervisorContext`. Keeps
    // specialists from silently inheriting the parent's persistent state.
    const memoryContent = statelessSpecialist ? '' : memoryManager.getContent();

    const stableParts: string[] = [];
    if (agentContent) stableParts.push(agentContent);
    if (memoryContent) stableParts.push(`\n\n## Core Memory\n${memoryContent}`);
    if (context) stableParts.push(`\n\nContext: ${context}`);

    if (statelessSpecialist) {
      // A specialist is not the supervisor: it must not be told to delegate
      // and reply with an acknowledgement, to track the conversation's todo
      // list, or that results "are delivered to this conversation". Background
      // specialists used to get the supervisor's framing here and acted on it
      // (re-spawning their own task, running the supervisor's whole plan). Same
      // role and result contract as an inline specialist (specialist.ts).
      stableParts.push(`\n\n${[
        '## Role',
        'You are a focused sub-agent (specialist). Complete ONLY the task assigned to you (given in the user message) — not the wider request it was split from.',
        'Do not ask clarifying questions. Return your complete findings as plain text.',
        'If you need to reference files, include their full path and description in your response.',
        'You have skills at your disposal, use them if they help with your task.',
        '',
        ...SPECIALIST_RESULT_CONTRACT,
      ].join('\n')}`);
    } else {
      stableParts.push(`

## Task execution
For quick tasks (single tool call, simple questions), respond directly. For multi-step or long-running tasks, prefer spawning a background specialist via spawn_specialist with background: true and immediately reply with a brief acknowledgement — this frees you to handle new messages while the task runs. When you need a specialist's result to continue this turn (to act on it, or to decide your next step), call await_specialists with its job ID instead; the chat waits meanwhile, so do this only when the result is needed now, and pass timeout_seconds when you expect it to be quick. If it returns "Still running", reply and let the result come later. Once you have delegated a piece of work, do not also do it yourself: if the specialist finishes while you are still working, its result is delivered to you in this turn; otherwise you are re-invoked with it after you reply. For multi-step tasks you handle directly, use todo_create to set a goal and task list before starting work, then call todo_update to mark items done as you progress.

The date and time, your active todos and any running specialists come in "Current state" notes the system adds to the conversation, and again whenever they change. Only the newest note counts: older ones stay as history.

Todo lists are per-task, not permanent: a leftover list is cleared at the next user message once it is fully done, or once it has gone untouched for ~30 minutes with no background specialists running (a recently-updated list survives, so pausing mid-task to ask the user something is safe). If you delegate a todo item to a background specialist, link it by calling todo_update with waiting_on_job_id set to the job ID returned by spawn_specialist — the item then shows as delegated (in progress, not dropped), and when the specialist completes you will be re-invoked with the list so you can mark it done and continue the remaining items. Ending your turn with pending items that are delegated to running background jobs is normal and correct — reply to the user and stop.`);
      stableParts.push(`

## Spawning Specialist Agents and Scheduling Tasks
- You can spawn specialist agents to delegate work using the spawn_specialist tool and schedule tasks using the schedule_task tool
- Delegation must use \`spawn_specialist\`. If that tool is not loaded, use \`search_tools\`/\`load_tools\` to load the \`agents\` family. Never use \`run_shell\` to imitate delegation or invoke another agent tool.
- **Background specialists**: results are delivered automatically to this conversation when complete — do not re-check, re-spawn, or redo their work. Any currently running specialists are listed under "Background Specialists In Progress" in the current-state notes. After spawning, tag any todo items the specialist is handling via todo_update with waiting_on_job_id (see Task execution above).
- **Scheduled tasks** (cron): never assume a schedule exists based on chat history alone — verify with the scheduling tools before creating or modifying one.`);
    }

    if (!statelessSpecialist) {
      stableParts.push(`

## Memory policy
You have two persistent stores. Choosing the right one — or neither — is your job; nothing is written automatically.
- **Core Memory** (\`memory_append store:'core'\` → MEMORY.md, injected every request): durable identity, standing rules, and stable preferences. Keep it lean. Example: *user states a standing preference ("always reply in metric units") → core.*
- **Recall** (\`memory_append store:'recall'\` → searchable notes, surfaced only when relevant): episodic, dated knowledge worth finding again. Examples: *resolved a non-obvious error/bug → recall; concluded an analysis or learned a durable fact about a system or person → recall.*
- **Nothing**: routine chit-chat, ephemeral task chatter, and anything already captured in the conversation itself. When in doubt, don't write — an over-full store makes everything harder to find.

Reach for **\`memory_recall\`** when the user references past work you don't see in the current conversation, mentions an unfamiliar entity you may have notes on, or before re-deriving something you have plausibly already worked out and saved. Relevant recalled notes are also injected automatically under "## Recalled notes" when they match — \`memory_recall\` is for deliberate, deeper queries.

## Delegating with context and memory
When delegating to a specialist via \`spawn_specialist\`, \`task_description\` must be self-contained and \`context_snapshot\` is the specialist's ONLY memory/context handoff: specialists do not see this conversation, do not see recalled RAG notes, do not see Core Memory, and have no memory tools. Before spawning, if the task depends on prior work or durable facts, call \`memory_recall\` and/or \`memory_read\` yourself, then include only the relevant excerpts under a labelled \`## Relevant memory\` section in \`context_snapshot\`. Do NOT paste the full MEMORY.md. Do NOT include secrets — the snapshot may be retained in job/orchestration records. After reviewing a specialist's result, save any durable findings with your own memory tools.`);
    } else {
      stableParts.push(`

## Memory policy (disabled for this specialist run)
You are running as a stateless specialist. You have NO access to Core Memory (MEMORY.md) or RAG; memory tools have been removed from your tool set. The supervisor pre-loaded any context you need under \`## Context from Supervisor\` in your task message — use only what is there. Do not call memory tools (they are unavailable). After you return a result, the supervisor decides whether to save anything durable.`);
    }

    if (agentConfig.injectAvailableAgents && !statelessSpecialist) {
      const allAgents = agentRegistry.listAgents().filter(a => a.id !== agentId);
      if (allAgents.length > 0) {
        const agentLines = allAgents
          .map(a => `- **${a.id}**${a.description ? `: ${a.description}` : ''}`)
          .join('\n');
        stableParts.push(`\n\n## Available Agents\nYou can delegate tasks to the following agents using the spawn_specialist tool with the agent_id parameter:\n${agentLines}`);
      }
    }

    if (agentConfig.injectSkills) {
      let skills = await listSkills();
      if (Array.isArray(agentConfig.allowedSkills)) {
        skills = skills.filter(s => (agentConfig.allowedSkills as string[]).includes(s.name));
      }
      if (skills.length > 0) {
        const skillLines = skills.map(s => `- **${s.name}**: ${s.description}`).join('\n');
        stableParts.push(`\n\n## Available Skills\nUse skill_get to load a skill's instructions before executing it:\n${skillLines}`);
      }
    }

    if (agentConfig.injectWorkflows) {
      const allowedWf = agentConfig.allowedWorkflows;
      const rows = await (Array.isArray(allowedWf) && allowedWf.length > 0
        ? db.select({ id: workflowsTable.id, name: workflowsTable.name, description: workflowsTable.description })
            .from(workflowsTable).where(inArray(workflowsTable.id, allowedWf))
        : Array.isArray(allowedWf) && allowedWf.length === 0
          ? Promise.resolve([])
          : db.select({ id: workflowsTable.id, name: workflowsTable.name, description: workflowsTable.description })
              .from(workflowsTable).where(ne(workflowsTable.status, 'archived')));
      if (rows.length > 0) {
        const wfLines = rows.map(w => `- **${w.id}** (${w.name})${w.description ? `: ${w.description}` : ''}`).join('\n');
        stableParts.push(`\n\n## Available Workflows\nUse workflow_run to trigger a workflow by id:\n${wfLines}`);
      }
    }

    stableParts.push(`

## Persistent Tools Environment
The following directories on the workspace PVC survive pod restarts and are on your PATH:
- \`/workspace/tools/bin\` — custom binaries and shell wrappers (on PATH)
- \`/workspace/tools/lib/python\` — Python packages (\`PIP_TARGET\` is set here; bare \`pip install <pkg>\` lands here)
- \`/workspace/tools/lib/node/node_modules\` — npm globals (\`npm_config_prefix\` is set; bare \`npm install -g <pkg>\` lands here)
- \`/workspace/tools/share\` — misc data files

**Installing tools persistently:**
- Python: \`pip install <pkg>\` (no flags needed — PIP_TARGET is pre-set)
- npm: \`npm install -g <pkg>\`
- Static binary: \`curl -Lo /workspace/tools/bin/<name> <url> && chmod +x /workspace/tools/bin/<name>\`

**Do not use \`apt-get\`** to install tools — apt writes to the container's ephemeral layer and is lost on pod restart. If a package truly requires apt, request it be added to the base image.

## Shell command execution
Guidance for the \`run_shell\` tool (kept here, once, rather than repeated in every tool schema):
- **Scope:** use it only for operating-system shell commands and process operations. It cannot delegate tasks or invoke framework tools; use the relevant tool directly, loading its family first when necessary.
- **Approval:** dangerous commands require user approval before they run; a denial or approval timeout is reported back to you so you can adjust or offer to retry.
- **Timeout:** long-running commands are killed after a configurable timeout (\`tools.commandTimeoutMs\`); the killed-after message tells you the exact limit at runtime. Split work into steps, or run it in the background.
- **Background work:** start it with its output redirected and note the pid, e.g. \`nohup python3 job.py > job.log 2>&1 & echo $!\`. \`run_shell\` returns as soon as the foreground part finishes; the job keeps running. To record how it ended, have it write its exit code: \`(python3 job.py > job.log 2>&1; echo $? > job.exit) &\`.
- **Waiting:** don't poll with \`sleep\` — each poll costs a step. Call \`wait_for\` once with the pid, the log and a pattern, or a done-marker file; it returns as soon as the work finishes, and after a timeout says it is still running so you can call it again.
- **Environment variables:** \`TELEGRAM_CHAT_ID\` and \`TELEGRAM_BOT_TOKEN\` are available. If a GitHub token is configured, \`GH_TOKEN\` and \`GITHUB_TOKEN\` are set (bare token) — use them for \`gh\` and the GitHub API instead of reading \`.git-credentials\`.`);

    return stableParts.join('');
  }

  /**
   * Precedence: executor config (per-call override) → agent config (soul.yaml
   * temperature) → global config.yaml llm.temperature → default. A per-agent
   * temperature previously could never take effect once the global config set
   * one — backwards from every other per-agent setting (model, fallbacks,
   * skills all let the agent override the global default).
   */
  private getTemperature(agentId: string = 'default'): number {
    const sm = agentRegistry.getSoulManager(agentId);
    return (
      this.config.temperature ??
      sm.getConfig().temperature ??
      configManager.get().llm?.temperature ??
      0.7
    );
  }

  private isMemoryEnabled(): boolean {
    return (
      (configManager.get().memory?.enabled ?? process.env.ENABLE_MEMORY === 'true')
    );
  }

  private getForkAndWaitGuidance(): string {
    return `

## Fork-and-Wait for Parallel Sub-Tasks
You are running as a background specialist. When you need multiple sub-tasks done in parallel:
1. Call spawn_specialist with background:true for each sub-task — you get a jobId immediately.
2. After spawning all of them, call await_specialists with the list of jobIds to block until all finish.
3. Use the returned results to decide your next steps.

**Do NOT start doing the work yourself after spawning specialists** — wait for await_specialists to return their results first. Proceeding without waiting duplicates work and produces conflicting outputs.`;
  }

  /**
   * Build the final response text by appending completed specialist results.
   * Called after generateText completes (both primary and fallback paths).
   * Only awaits background specialists when running as a background specialist
   * (specialistId is set). A supervisor turn returns at once: the caller sends
   * the jobs still left in `turnJobIds` to a synthesis turn with
   * dispatchTurnSpecialists, after it has stored the reply (#101).
   */
  private async finalizeResponseWithSpecialists(
    baseText: string,
    chatId?: string,
    showThinking = false,
    turnJobIds?: Set<string>,
    isBackgroundSpecialist = false,
  ): Promise<string> {
    if (isBackgroundSpecialist) {
      if (!chatId || !turnJobIds || turnJobIds.size === 0) return showThinking ? baseText : stripThinkingTokens(baseText);
      const specialistResults = await this.awaitPendingSpecialists(turnJobIds);
      const stripped = showThinking ? baseText : stripThinkingTokens(baseText);
      return stripped + specialistResults;
    }

    return showThinking ? baseText : stripThinkingTokens(baseText);
  }

  /**
   * Wait for background specialists spawned during this turn to complete.
   * Only waits for the job IDs in turnJobIds — never picks up jobs from
   * previous turns. Event-driven via schedulerService.waitForJobs (Postgres
   * LISTEN/NOTIFY) instead of polling the jobs table every 2s.
   */
  private async awaitPendingSpecialists(turnJobIds: Set<string>, maxWaitMs = 120_000): Promise<string> {
    const ids = [...turnJobIds];
    const resolved = await schedulerService.waitForJobs(ids, maxWaitMs);

    const completedJobs = ids
      .map((id) => resolved.get(id))
      .filter((job): job is NonNullable<typeof job> => !!job && (job.status === 'completed' || job.status === 'max_steps_reached'));

    if (completedJobs.length === 0) {
      const stillPending = ids.filter((id) => !resolved.get(id));
      if (stillPending.length > 0) {
        console.log(`[LLMExecutor] awaitPendingSpecialists timed out after ${maxWaitMs}ms for ${stillPending.length} job(s)`);
      }
      return '';
    }

    const resultCap = configManager.get().llm?.specialistResultTruncateChars ?? 3000;
    const results = completedJobs
      .sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0))
      .map((job) => {
        const taskLabel = job.taskDescription?.split('\n')[0]?.slice(0, 80) ?? 'Task';
        const truncated = truncateSpecialistResult(job.result ?? '', resultCap);
        return `[${taskLabel}]\n${truncated}`;
      })
      .join('\n\n');

    return `\n\n## Specialist Results\n\n${results}`;
  }

  /**
   * The turn of an agent with `executor: pi` (#93): handed to pi whole, and pi's final answer is
   * the reply. Same ChatResponse as a native turn; a requested /cancel gives the native "Stopped"
   * reply, and a pi that cannot run is a `[Harness]` error, never a quiet fall back to the native
   * loop. No parts are returned: pi's tool calls are not AI SDK messages to replay.
   */
  private async chatInHarness(options: ChatOptions, turnId: string, signal: AbortSignal | undefined, cancellable: boolean): Promise<ChatResponse> {
    const { agentId = 'default', chatId, threadId, messages, context, memoryScope, modelOverride, specialistId, orchestrationRunId } = options;
    // Each channel hands over the approver its own tools ask with; without one, the chat is asked
    // the way createChatApprover asks a background run's chat. With no chat, gated calls are blocked.
    let sendApprovalRequest = options.sendApprovalRequest;
    if (!sendApprovalRequest && chatId) {
      const { createChatApprover } = await import('../channels/approval');
      sendApprovalRequest = createChatApprover(chatId, `agent ${agentId}`);
    }
    try {
      const result = await runHarnessChat({
        agentId,
        chatId,
        threadId,
        turnId,
        messages,
        context,
        memoryScope,
        modelOverride: modelOverride ?? this.config.model,
        runId: specialistId ?? orchestrationRunId,
        signal,
        sendApprovalRequest,
      });
      const { usage } = result;
      const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
      return {
        type: 'text',
        text: result.text,
        provider: result.modelUsed,
        turnId,
        result: {
          text: result.text,
          steps: [],
          totalUsage: {
            inputTokens,
            outputTokens: usage.output,
            inputTokenDetails: { noCacheTokens: usage.input, cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite },
            ...(usage.reasoning > 0 ? { outputTokenDetails: { reasoningTokens: usage.reasoning } } : {}),
          },
        },
      };
    } catch (error) {
      if (cancellable && chatId && turnCancellation.requested(chatId)) {
        console.log(`[LLMExecutor] pi turn ${turnId} cancelled for chat ${chatId}.`);
        return { type: 'text', text: '⏹ Stopped. pi was stopped mid-run; anything it already changed stands.', turnId, cancelled: true };
      }
      if (error instanceof Error && error.name === 'AbortError') throw error;
      const reason = error instanceof Error ? error.message : String(error);
      const message = `[Harness] This agent runs in pi, and the pi run failed: ${reason}`;
      emitStep({
        id: crypto.randomUUID(),
        sessionId: chatId ?? 'web',
        threadId: threadId ?? chatId,
        timestamp: new Date().toISOString(),
        stepIndex: 0,
        finishReason: 'error',
        agentId,
        specialistId: specialistId ?? orchestrationRunId,
        turnId,
        phase: 'main',
        errorMessage: message,
        harness: 'pi',
      });
      throw new Error(message, { cause: error });
    }
  }

  async chat(options: ChatOptions): Promise<ChatResponse> {
    // Fail-safe: refuse to process if config has a syntax error
    if (!configManager.isValid()) {
      throw new Error(`[Config] Invalid configuration: ${configManager.error}`);
    }

    const cfg = configManager.get().llm ?? {};
    const { messages, context = '', memoryScope, chatId, threadId, tools, agentId = 'default', modelOverride, specialistId, orchestrationRunId, abortSignal, turnJobIds, userInitiated, resumeMessages, statelessSpecialist = false, supervisorContext, runScopeId } = options;
    // Groups this turn's steps and links them to the conversation rows. Generated
    // here when the caller didn't supply one, and returned on the response.
    const turnId = options.turnId ?? crypto.randomUUID();
    const maxSteps = options.maxSteps ?? cfg.maxSteps ?? 10;
    const maxTokens = this.config.maxTokens ?? cfg.maxTokens ?? undefined;
    const showThinking = cfg.showThinking === true;
    // When enabled, steps stream through thinking → responding → done stages via
    // streamText, with the early stages shown live-only. When off, the classic
    // single-shot generateText path runs unchanged — the safe rollout default.
    // Persistence is identical either way: one row per step.
    const progressiveSteps = cfg.progressiveSteps === true;
    // Base for deterministic per-step ids, shared between the live fullStream
    // stages and the final onStepFinish emit so the thought stream replaces the
    // step row in place (live-only correlation; never persisted).
    // Steps are stamped with the thread they belong to. Callers that have not
    // resolved a thread fall back to their chatId, which is the root-thread id
    // (#41) — so this is today's identity either way until reads flip in #45.
    const stepThreadId = threadId ?? chatId;
    const stepIdBase = turnId ?? specialistId ?? orchestrationRunId ?? chatId ?? 'web';
    const makeStepId = (phase: string, n: number) => `${stepIdBase}:${phase}:${n}`;
    const maybeStrip = (text: string) => (showThinking ? text : stripThinkingTokens(text));

    // Register an AbortController for this specialist so the cancellation API can
    // interrupt the LLM mid-generation. Only register if the caller hasn't already
    // provided a signal (the specialist.ts inline path passes one explicitly).
    let ownController: AbortController | undefined;
    if (specialistId && !abortSignal) {
      ownController = cancellationRegistry.register(specialistId);
    }

    // Register user-initiated supervisor turns so `/cancel` can interrupt the
    // turn the user is watching. Specialists keep the specialistId-keyed
    // registry above; this one is keyed by chatId, which is all `/cancel` knows.
    const cancellableTurn = userInitiated && chatId && !specialistId && !orchestrationRunId;
    // An agent configured to run in pi always does (#93): every channel reaches it through here.
    // Stateless specialists never get this far (runScheduledTask and executeSpecialist branch first).
    const inHarness = !statelessSpecialist && isHarnessAgent(agentId);
    const turnCancel = cancellableTurn
      // A pi turn has no step boundary to stop at gracefully: any /cancel stops pi.
      ? turnCancellation.register(chatId, turnId, turnJobIds, { abortOnGraceful: inHarness })
      : undefined;
    if (turnCancel && chatId) {
      emitTurn({ id: crypto.randomUUID(), kind: 'start', chatId, turnId, agentId, timestamp: new Date().toISOString() });
    }

    // A caller-supplied signal and our own both need to abort the call. Merge
    // rather than pick, so neither cancellation path is silently dropped.
    const signals = [abortSignal, ownController?.signal, turnCancel?.signal].filter(
      (sig): sig is AbortSignal => sig !== undefined,
    );
    const effectiveAbortSignal =
      signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);

    if (inHarness) {
      try {
        return await this.chatInHarness(options, turnId, effectiveAbortSignal, !!turnCancel);
      } finally {
        if (ownController && specialistId) cancellationRegistry.unregister(specialistId);
        if (turnCancel && chatId) {
          turnCancellation.unregister(chatId, turnId);
          emitTurn({ id: crypto.randomUUID(), kind: 'end', chatId, turnId, agentId, timestamp: new Date().toISOString() });
        }
      }
    }

    const sm = agentRegistry.getSoulManager(agentId);
    const agentConfig = sm.getConfig();

    const models = resolveModelList(
      modelOverride ?? this.config.model ?? agentConfig.model,
      modelOverride ? [] : agentConfig.fallbacks,
    );
    if (models.length === 0) {
      throw new Error('No LLM provider available — set at least one API key');
    }

    const [primary, ...fallbacks] = models;
    console.log(
      `[LLMExecutor] agent=${agentId} model=${primary.modelString} temp=${this.getTemperature(agentId)} maxSteps=${maxSteps}${maxTokens !== undefined ? ` maxTokens=${maxTokens}` : ''}${specialistId ? ` specialist=${specialistId}` : ''}`,
    );
    if (fallbacks.length) console.log(`[LLMExecutor] Fallbacks: ${fallbacks.map(m => m.modelString).join(', ')}`);

    // ── Todo fresh-start policy ─────────────────────────────────────────────
    // Todos are task-scoped, approximated with three signals; on a
    // user-initiated turn a leftover list is cleared unless the task is
    // plausibly still in flight:
    //   1. all items done                          → task finished, clear
    //   2. pending items, background jobs running  → delegated, keep (the
    //      synthesis turn needs the list to know what to resume)
    //   3. pending items, no jobs                  → keep only while fresh
    //      (updated within TODO_STALE_TTL_MS — covers the ask-clarify-continue
    //      flow); stale means abandoned, clear
    // Automated turns (cron, specialist, synthesis) never clear — they must
    // see the list they're resuming.
    if (userInitiated && chatId) {
      const leftoverList = todoManager.load(chatId);
      if (leftoverList) {
        const leftoverPending = todoManager.pendingItems(leftoverList);
        if (leftoverPending.length === 0) {
          todoManager.clear(chatId);
          console.log('[LLMExecutor] Cleared completed todo list at start of user turn');
        } else if (todoManager.isStale(leftoverList)) {
          const activeJobs = await getRunningJobsForChat(chatId).catch(() => []);
          if (activeJobs.length === 0) {
            todoManager.clear(chatId);
            console.log(`[LLMExecutor] Cleared stale todo list (${leftoverPending.length} pending item(s), no background jobs, untouched past TTL) at start of user turn`);
          }
        }
      }
    }

    // Resolve deferred mode before building the prompt so its compact family
    // directory can advertise only capabilities in this request's final,
    // already-profiled/filtered ToolSet. The mutable active set lives for this
    // chat() call and is read again before every model step.
    const deferredEnabled =
      (configManager.get().tools?.deferredTools === true ||
        process.env.DEFERRED_TOOLS === '1' ||
        process.env.DEFERRED_TOOLS === 'true') &&
      !!tools &&
      Object.keys(tools ?? {}).length > 0;
    const deferredActive = deferredEnabled && tools
      ? initialActiveTools(tools)
      : undefined;
    const deferredFamilyDirectory = deferredActive && tools
      ? formatDeferredToolFamilyDirectory(tools, deferredActive)
      : '';

    // The clock, todos and running specialists. Sent with the user's message and
    // then only as notes at the end, so no step rewrites what an earlier one sent
    // and the model server can reuse its prompt cache (#107).
    const turnState = await openTurnState(chatId, {
      specialistId: statelessSpecialist ? specialistId : undefined,
      runScopeId,
    });
    const baseSystem = await this.getSystemPrompt(context, agentId, statelessSpecialist);
    // Computed once per turn: load_tools changes the active set, not this list.
    const baseStableSystem = deferredFamilyDirectory
      ? `${baseSystem}\n\n${deferredFamilyDirectory}`
      : baseSystem;
    // Append fork-and-wait guidance when running as a background specialist with sub-agent tools
    const stableSystemPrompt = specialistId && tools && 'spawn_specialist' in tools
      ? baseStableSystem + this.getForkAndWaitGuidance()
      : baseStableSystem;
    const temperature = this.getTemperature(agentId);
    // Auxiliary/control turns (max-steps summary, todo-check) are constrained
    // instruction-following tasks ("write a status update", "call this one
    // tool or don't"), not creative chat — a low temperature makes tool-call
    // arguments and structured output more reliable than the chat-tuned main
    // temperature. The finalise turn is deliberately NOT in this group: it is
    // a compute turn that runs on the main model at the main temperature.
    const auxTemperature = 0.2;
    const enableMemory = this.isMemoryEnabled();
    const agentRagEnabled = agentConfig.ragEnabled ?? true; // default: RAG enabled

    const additionalInstructions = agentConfig.additionalInstructions?.trim();
    // Stable block: identical across every step of this turn (and across turns
    // until agent config/soul/memory changes) — this is what a provider prompt
    // cache keys on, so volatile content (timestamp, todos, running jobs) must
    // never appear here. See turnState above.
    const stableSystemContent = additionalInstructions
      ? `## Framework Instructions\n${stableSystemPrompt}\n\n## Additional Instructions\n${additionalInstructions}`
      : stableSystemPrompt;
    // Combined view used only for step-log display (systemPrompt field) — not
    // sent to the model as a single block.
    const systemContent = `${stableSystemContent}\n\n${turnState.block}`;
    const mappedMessages = messages.flatMap(toModelMessages);

    // ── RAG: retrieve once per turn, not once per step. ─────────────────────
    // Hybrid retrieval used to run inside a per-doGenerate middleware, which
    // fired on every step of the multi-step loop and again in the
    // finalise/todo-check phases — up to `maxSteps + 2` retrievals for one
    // result. Do it once here, keyed on the last user message, and inject the
    // result directly into the message list (a user-adjacent block, not the
    // system message, so the cached stable system prefix stays byte-stable).
    // Skipped entirely for stateless specialists — the supervisor is
    // responsible for pre-loading relevant notes into `supervisorContext`.
    let injectedRagContext: string | undefined;
    if (enableMemory && memoryScope && chatId && agentRagEnabled && !statelessSpecialist) {
      const lastUserText = [...messages].reverse().find((m) => m.role === 'user')?.content?.trim();
      if (lastUserText) {
        try {
          // No chatId filter (#25): curated notes are recalled across chats.
          const memoryContext = await retrieveContext({ query: lastUserText, scope: memoryScope, limit: 5, agent: agentId });
          if (memoryContext) {
            injectedRagContext = memoryContext;
            setRagContext(chatId, memoryContext);
            const contextSection = `## Recalled notes\n${memoryContext}\n\n`;
            for (let i = mappedMessages.length - 1; i >= 0; i--) {
              const m = mappedMessages[i];
              if (m.role === 'user') {
                mappedMessages[i] = prependToUserContent(m, contextSection);
                break;
              }
            }
          }
        } catch (err) {
          console.error('[LLMExecutor] RAG retrieval failed:', err);
        }
      }
    }

    // Prepend the supervisor's context snapshot to the last user message so the
    // specialist sees it as part of the task. Kept out of the system prompt
    // (which is byte-stable for cache hits) and out of Core Memory / RAG. Only
    // used when the caller opted into stateless-specialist mode.
    if (statelessSpecialist && supervisorContext) {
      const ctxSection = `## Context from Supervisor\n${supervisorContext}\n\n`;
      for (let i = mappedMessages.length - 1; i >= 0; i--) {
        const m = mappedMessages[i];
        if (m.role === 'user') {
          mappedMessages[i] = prependToUserContent(m, ctxSection);
          break;
        }
      }
    }

    const fullMessages: ModelMessage[] = [
      {
        role: 'system',
        content: stableSystemContent,
        // Cache-control breakpoint after the stable block. Anthropic-specific;
        // ignored by other providers (providerOptions are namespaced).
        providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      },
      ...withTurnState(mappedMessages, turnState.block),
      // Crash recovery: replay tool activity this turn already executed before a
      // restart, so the model continues rather than redoing it. Empty in the
      // normal (non-resumed) path. See src/lib/agent/resume.ts.
      ...(resumeMessages ?? []),
    ];
    if (resumeMessages?.length) {
      console.log(`[LLMExecutor] Resuming turn ${turnId} with ${resumeMessages.length} replayed message(s) from prior steps`);
    }

    const replayedToolMessages = mappedMessages.filter((m) => m.role === 'tool').length;
    const wrapModel = (model: LanguageModel): LanguageModel => wrapModelWithToolCompression(model, chatId, { replayed: replayedToolMessages });

    // A supervisor turn gets the result of each background specialist it spawned
    // as soon as that job finishes, at the next step (#101). Delivered jobs leave
    // `turnJobIds`, so the caller only sends the rest to a synthesis turn.
    // Specialists wait on their own children with await_specialists instead.
    const deliveries = turnJobIds && !specialistId
      ? createTurnDeliveries(turnJobIds, {
          resultCap: cfg.specialistResultTruncateChars ?? 3000,
          logLabel: `turn ${turnId}`,
        })
      : undefined;
    // Everything the framework tells the model mid-turn, added at the end and
    // kept in place (#107). State comes last, so the newest list is what it reads.
    const turnNotes = createTurnNotes([...(deliveries ? [deliveries] : []), turnState.notes()]);

    // ── #19 part 2: deferred / on-demand tool loading (opt-in) ──────────────
    // When enabled, only a small core plus the search_tools/load_tools meta-
    // tools are exposed to the model; the rest are withheld via a per-step
    // activeTools gate until the model loads them. The full tool set is still
    // built and executable — only the serialized schemas shrink. Off by default
    // → effectiveTools === tools and no prepareStep, i.e. byte-identical.
    // ── #56: repeated-tool-call circuit breaker ────────────────────────────
    // One breaker per chat() call, i.e. per execution context, so counters
    // never leak across turns and a specialist's calls (which build their own
    // in specialist.ts) can never collide with this turn's. Shared by the main,
    // finalise and todo-check phases below, which all derive from `tools` —
    // they are one turn and a loop that spans them is still a loop.
    const loopBreaker = createLoopBreaker();
    const guardedTools = withLoopBreaker(
      tools,
      loopBreaker,
      `agent=${agentId} turn=${turnId}${specialistId ? ` specialist=${specialistId}` : ''}`,
    );

    let effectiveTools = guardedTools;
    if (deferredActive && guardedTools) {
      // The deferred meta-tools are deliberately left unguarded: they carry the
      // per-step activation state the gate reads, and are not task work.
      effectiveTools = { ...guardedTools, ...createDeferredToolControls(guardedTools, deferredActive) };
      console.log(`[LLMExecutor] Deferred tool loading on: ${deferredActive.size}/${Object.keys(effectiveTools).length} tools active initially`);
    }

    const toolOptions = effectiveTools && Object.keys(effectiveTools).length > 0
      ? {
          tools: effectiveTools,
          toolChoice: 'auto' as const,
          // Second condition is the graceful `/cancel` brake: evaluated after
          // each completed step, so the in-flight tool call still finishes and
          // its result is kept before the loop unwinds into the summary branch.
          stopWhen: turnCancel
            ? [stepCountIs(maxSteps), () => turnCancel.shouldStop()]
            : stepCountIs(maxSteps),
          prepareStep: async ({ messages }: { messages: ModelMessage[] }) => {
            const withNotes = await turnNotes.apply(messages);
            return {
              ...(deferredActive
                ? { activeTools: [...deferredActive] as (keyof typeof effectiveTools)[] }
                : {}),
              ...(withNotes ? { messages: withNotes } : {}),
            };
          },
        }
      : {};

    // ── #18 Context-size attribution (dev flag) ─────────────────────────────
    // Serialize the exact outgoing payload and log a ranked per-section token
    // table so tool-surface / description / memory optimisations can be ranked
    // by measured impact. Gated behind config llm.debugContextSize (or the
    // DEBUG_CONTEXT_SIZE env var) — off by default, zero cost when off. Runs
    // once here (per chat() call = one payload); the log header spells out how
    // this per-request size relates to cumulative turn usage.
    const debugContextSize =
      cfg.debugContextSize === true ||
      process.env.DEBUG_CONTEXT_SIZE === '1' ||
      process.env.DEBUG_CONTEXT_SIZE === 'true';
    if (debugContextSize) {
      try {
        const mcpPrefixes = (configManager.get().tools?.mcpServers ?? [])
          .map((s) => (s?.name ? `${s.name}_` : ''))
          .filter(Boolean);
        const attributionInput = {
          stableSystem: stableSystemContent,
          volatileSystem: turnState.block,
          // Without the state block, which is counted on its own.
          messages: [...mappedMessages, ...(resumeMessages ?? [])].filter((m) => m.role !== 'system'),
          tools,
          ragContext: injectedRagContext,
        };
        const report = buildAttributionReport(attributionInput, { mcpPrefixes });
        // Exact-total calibration is opt-in (extra network call) via
        // DEBUG_CONTEXT_EXACT, since it hits the Anthropic count_tokens API.
        if (process.env.DEBUG_CONTEXT_EXACT === '1' || process.env.DEBUG_CONTEXT_EXACT === 'true') {
          report.exactTotal = await countTokensAnthropic(attributionInput, parseModelString(primary.modelString)?.modelId);
        }
        logger.info(
          {
            event: 'context_attribution',
            agentId,
            model: primary.modelString,
            ...report,
          },
          '[LLMExecutor] Context attribution',
        );
        console.log(`[LLMExecutor] Context attribution (agent=${agentId} model=${primary.modelString})` + formatAttributionTable(report));
      } catch (err) {
        console.warn('[LLMExecutor] Context attribution failed (non-fatal):', err);
      }
    }

    // What the channel needs to compact the conversation after this turn (#110).
    // Only for turns that load the conversation's history: a person's.
    const compactionBasis = (resolved: ResolvedModel, result: GenerationResult, reply: string): CompactionBasis | undefined => {
      if (!userInitiated || !chatId || specialistId || orchestrationRunId || cfg.compaction?.enabled === false) return undefined;
      return {
        model: resolved,
        system: fullMessages[0],
        tools: effectiveTools,
        ...(deferredActive ? { activeTools: [...deferredActive] } : {}),
        nextPromptTokens: nextPromptTokens({
          firstStepTokens: result.steps[0]?.usage?.inputTokens,
          messages: fullMessages,
          resumeMessages,
          reply,
          responseMessages: result.response?.messages,
        }),
        rows: messages.length + 1,
        triggerTokens: triggerTokensFor(cfg.compaction, models.map((m) => m.modelString)),
        keepRecentTokens: cfg.compaction?.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS,
      };
    };

    const tryGenerate = async (resolved: ResolvedModel): Promise<ChatResponse> => {
      let stepIndex = 0;
      const genStart = Date.now();
      /** True once `/cancel` has been requested for this turn. Re-read rather
       *  than snapshotted, so a cancel arriving during the post-turn auxiliary
       *  passes still short-circuits them. */
      const cancelRequested = (): boolean =>
        !!(turnCancel && chatId && turnCancellation.requested(chatId));

      /**
       * Binds `runAuxPass` (see aux-pass.ts for why the post-turn passes must
       * never throw out of here) to this turn's logging context: a failed pass
       * is logged and persisted as an error step, so it shows up in the trace
       * instead of being silently absent from an otherwise normal turn.
       */
      const guardAuxPass = <T>(
        phase: AuxPhase,
        model: ResolvedModel,
        run: () => Promise<T>,
      ): Promise<T | undefined> =>
        runAuxPass(
          {
            phase,
            modelString: model.modelString,
            ...(effectiveAbortSignal !== undefined ? { abortSignal: effectiveAbortSignal } : {}),
            onFailure: ({ message }) => {
              console.error(
                `[LLMExecutor] ${phase} pass failed on ${model.modelString} ` +
                  `(non-fatal — keeping the response the main turn produced):`,
                message,
              );
              emitStep({
                id: crypto.randomUUID(),
                sessionId: chatId ?? 'web',
                threadId: stepThreadId,
                timestamp: new Date().toISOString(),
                stepIndex: 0,
                finishReason: 'error',
                agentId,
                specialistId: specialistId ?? orchestrationRunId,
                turnId,
                phase,
                model: model.modelString,
                errorMessage: `${phase} pass failed on ${model.modelString}: ${message}`,
              });
            },
          },
          run,
        );

      const genArgs: Parameters<typeof generateText>[0] = {
        model: wrapModel(resolved.model),
        messages: fullMessages,
        temperature,
        // Explicit so retryable failures (429/529) are retried by the SDK on
        // the primary model before the executor hops to a fallback — see
        // classifyError() below.
        maxRetries: 2,
        ...(maxTokens !== undefined ? { maxOutputTokens: maxTokens } : {}),
        ...(effectiveAbortSignal !== undefined ? { abortSignal: effectiveAbortSignal } : {}),
        ...toolOptions,
        onStepFinish: (step: StepView) => {
          const n = ++stepIndex;
          const stepTokens = step.usage
            ? ` | tokens in=${step.usage.inputTokens ?? '?'} out=${step.usage.outputTokens ?? '?'}`
            : '';
          console.log(`[LLMExecutor] ── Step ${n} | finishReason: ${step.finishReason}${stepTokens}`);

          if (step.toolCalls?.length) {
            for (const tc of step.toolCalls) {
              const inputSnippet = JSON.stringify(tc.input ?? {}).slice(0, 300);
              console.log(`[LLMExecutor]  → tool_call  : ${tc.toolName}  ${inputSnippet}`);
            }
          }

          if (step.toolResults?.length) {
            for (const tr of step.toolResults) {
              const outputSnippet = String(tr.output ?? '').slice(0, 300);
              console.log(`[LLMExecutor]  ← tool_result: ${tr.toolName}  ${outputSnippet}`);
            }
          }

          if (step.text) {
            console.log(`[LLMExecutor]  ✎ text: ${step.text.slice(0, 300)}`);
          }

          // step.reasoning is always Array<ReasoningPart> (never null/undefined),
          // so ?? never reaches step.reasoningText. Use reasoningText directly —
          // the SDK already joins all part.text values into a single string.
          const rawReasoning = step.reasoningText ?? undefined;
          // In progressive mode this is the final 'done' stage; it shares the
          // step's id with the earlier live stages so the thought stream replaces
          // the row in place. Off: classic random id (unchanged). Persisted once
          // either way.
          const stepId = progressiveSteps ? makeStepId('main', n) : undefined;
          emitStep({
            id: stepId ?? crypto.randomUUID(),
            stage: progressiveSteps ? 'done' : undefined,
            sessionId: chatId ?? 'web',
            threadId: stepThreadId,
            timestamp: new Date().toISOString(),
            stepIndex: n,
            finishReason: step.finishReason,
            text: step.text || undefined,
            reasoning: normalizeReasoning(rawReasoning),
            toolCalls: step.toolCalls?.map((tc) => ({ toolName: tc.toolName, input: tc.input })),
            toolResults: mapStepToolResults(step),
            ragContext: chatId ? consumeRagContext(chatId) : undefined,
            // Only store the system prompt on the first step to avoid duplication.
            systemPrompt: n === 1 ? systemContent : undefined,
            agentId,
            specialistId: specialistId ?? orchestrationRunId,
            turnId,
            phase: 'main',
            ...extractUsage(step.usage),
            model: resolved.modelString,
          });
        },
      };

      // Subset (progressive) vs full GenerateTextResult (classic) — downstream
      // reads .text/.steps/.usage, present on both; typed any to match the
      // file's existing result handling and satisfy ChatResponse.result.
      // Raced against the turn's own cancel signal so a force `/cancel` ends the
      // turn even while a tool is running (#99). Only user turns have one.
      const generation: Promise<GenerationResult> = progressiveSteps
        ? runStreamedGeneration(genArgs, {
            sessionId: chatId ?? 'web',
            agentId,
            specialistId: specialistId ?? orchestrationRunId,
            turnId,
            phase: 'main',
            model: resolved.modelString,
            makeStepId: (n) => makeStepId('main', n),
          })
        : generateText(genArgs);
      const result: GenerationResult = await raceAbort(generation, turnCancel?.signal);

      const durationMs = Date.now() - genStart;
      const usage = result.usage;
      const tokensIn = usage?.inputTokens ?? '?';
      const tokensOut = usage?.outputTokens ?? '?';
      console.log(
        `[LLMExecutor] Done | steps=${stepIndex} duration=${durationMs}ms tokens in=${tokensIn} out=${tokensOut} model=${resolved.modelString}`,
      );

      // Detect max-steps cutoff: last step ended with tool-calls
      // This can happen with OR without final text - the model may have generated
      // text like "let me continue working on this..." but hit the step limit.
      // Also detect output-token limit (finishReason: length) and treat gracefully.
      const lastStep = result.steps[result.steps.length - 1];
      // A graceful `/cancel` unwinds the tool loop the same way the step limit
      // does — the last step ends on 'tool-calls' — so both land in the summary
      // branch below and differ only in wording and specialist handling.
      const cancelledGracefully = cancelRequested();
      const hitMaxSteps = lastStep?.finishReason === 'tool-calls';
      const hitTokenLimit = lastStep?.finishReason === 'length';

      if (hitMaxSteps) {
        console.log(
          cancelledGracefully
            ? `[LLMExecutor] Cancel requested for chat ${chatId}. Stopping after step ${stepIndex} and requesting summary.`
            : `[LLMExecutor] Max steps reached (${maxSteps}). Requesting summary from model.`,
        );
        // Build a summary by asking the model to reflect on the steps taken so far
        const stepSummary = result.steps
          .flatMap((s) => [
            ...(s.toolCalls ?? []).map((tc) =>
              `- called ${tc.toolName}(${JSON.stringify(tc.input ?? {}).slice(0, 120)})`,
            ),
            ...(s.toolResults ?? []).map((tr) =>
              `- ${tr.toolName} returned: ${String(tr.output ?? '').slice(0, 200)}`,
            ),
            s.text ? `- said: ${s.text.slice(0, 200)}` : null,
          ])
          .filter(Boolean)
          .join('\n');

        // Constrained "summarize what happened" task — route to the cheaper
        // aux model unconditionally (see rec #9: auxiliary turns don't need
        // the full-price primary model).
        const summaryModel = resolveAuxModel(cfg.auxModel, resolved);
        const summaryResult = await guardAuxPass('summary', summaryModel, () => generateText({
          model: wrapModel(summaryModel.model),
          messages: [
            ...fullMessages,
            {
              role: 'assistant' as const,
              content: cancelledGracefully
                ? `[The user cancelled this request and I stopped mid-task. Here is what I did so far:\n${stepSummary}]`
                : `[I reached the maximum of ${maxSteps} steps and was cut off mid-task. Here is what I did so far:\n${stepSummary}]`,
            },
            {
              role: 'user' as const,
              content: cancelledGracefully
                ? 'You were stopped because the user cancelled this request. In 3-5 sentences, summarize: (1) what you actually completed, (2) any change you made that is now half-finished and may need cleaning up, and (3) what was left to do. Be concise and specific. Do not apologise and do not offer to continue.'
                : 'You were cut off after reaching the step limit. In 3-5 sentences, summarize: (1) what you accomplished, (2) where you stopped, and (3) what remains to be done. Be concise and specific.',
            },
          ],
          temperature: auxTemperature,
          maxRetries: 2,
          ...(maxTokens !== undefined ? { maxOutputTokens: maxTokens } : {}),
          // Honour a force `/cancel` that arrives while this summary is being
          // written — otherwise escalating after a graceful cancel would hang
          // on the very call meant to wrap things up.
          ...(effectiveAbortSignal !== undefined ? { abortSignal: effectiveAbortSignal } : {}),
        }));
        // No model-written summary (the aux model was unreachable): fall back to
        // the raw step trace we already built for the prompt. Less polished than
        // a summary, but it still tells the user what actually ran — strictly
        // better than failing the turn over the summary of a turn that worked.
        const summaryBody = summaryResult
          ? maybeStrip(summaryResult.text)
          : `The summary model was unavailable, so here is the raw step trace:\n\n${stepSummary}`;
        const summary = cancelledGracefully
          ? `⏹ Cancelled after ${stepIndex} step${stepIndex === 1 ? '' : 's'}.\n\n${summaryBody}`
          : `⚠️ Reached the ${maxSteps}-step limit mid-task.\n\n${summaryBody}`;
        // On max-steps, wait for any pending specialists before returning. On a
        // cancel, don't — blocking the user's stop for up to 120s on sub-agents
        // they just asked to abandon defeats the point (the force path has
        // already signalled them; the graceful path leaves them to finish and
        // report through the normal background-job channel).
        const finalSummary = cancelledGracefully
          ? summary
          : await this.finalizeResponseWithSpecialists(summary, chatId, showThinking, turnJobIds, !!specialistId);
        return { type: 'text', text: finalSummary, result, provider: resolved.modelString, hitMaxSteps: !cancelledGracefully, maxStepsUsed: maxSteps, turnId, responseMessages: result.response?.messages, compaction: compactionBasis(resolved, result, finalSummary), cancelled: cancelledGracefully };
      }

      if (hitTokenLimit) {
        // Output token limit hit — partial text was generated. Return what we have with a warning.
        console.log(`[LLMExecutor] Output token limit reached. Partial text length: ${result.text.length}`);
        const partialText = result.text || result.steps.map((s) => s.text).filter(Boolean).join('\n\n');
        const notice = `⚠️ Response truncated: the output token limit was reached. Consider increasing llm.maxTokens in config.yaml.\n\n${maybeStrip(partialText)}`;
        const finalNotice = await this.finalizeResponseWithSpecialists(notice, chatId, showThinking, turnJobIds, !!specialistId);
        return { type: 'text', text: finalNotice, result, provider: resolved.modelString, turnId, responseMessages: result.response?.messages, compaction: compactionBasis(resolved, result, finalNotice) };
      }

      // Background specialists await their children before returning; the main agent
      // returns immediately and lets background jobs complete independently.
      let cleanText = result.text;

      const finalisePrompt = agentConfig.finalisePrompt?.trim();
      // Auxiliary post-turn passes are skipped on a cancelled turn: the user
      // asked for this to stop, so spending further model calls polishing a
      // reply they interrupted is exactly what they said not to do.
      if (finalisePrompt && !cancelRequested()) {
        console.log(`[LLMExecutor] Running finalise turn for agent=${agentId}`);
        let finaliseStepIndex = 0;
        let replacementText: string | undefined;
        const finaliseTools = {
          ...(guardedTools ?? {}),
          ...makeReplaceFinalResponseTool((text: string) => { replacementText = text; }),
        };
        // This pass starts from the turn's initial messages again, so it needs its own notes.
        const finaliseNotes = createTurnNotes([turnState.notes()]);
        const finaliseToolOptions = {
          tools: finaliseTools,
          toolChoice: 'auto' as const,
          stopWhen: stepCountIs(maxSteps),
          prepareStep: async ({ messages }: { messages: ModelMessage[] }) => {
            const updated = await finaliseNotes.apply(messages);
            return updated ? { messages: updated } : {};
          },
        };
        const frameworkNote =
          'Framework note: This is a finalise/verification turn. Your previous response — shown in the assistant turn immediately above — ' +
          'has ALREADY been delivered to the user as your reply; the framework delivers it automatically (e.g. over Telegram). ' +
          'You do NOT need to, and must NOT, send that response to the user yourself by any means ' +
          '(do not look up bot tokens, call messaging APIs, or use the terminal to deliver it — that would double-send).\n\n' +
          'Use tools to complete any outstanding work (writing reports, generating links, running checks). ' +
          'Your plain text in this turn is NOT shown to the user — it is internal trace only. ' +
          'If, and ONLY if, the already-delivered response above needs to change (e.g. to include a link you just generated, or to correct a factual error), ' +
          'call `replace_final_response(replacement_text)`. That tool OVERWRITES the delivered response with whatever you pass, ' +
          'so pass the entire corrected reply — the original text you are keeping, copied out in full, plus your changes. ' +
          'Anything you omit disappears from the reply. Otherwise simply finish without calling it.\n\n' +
          '--- Agent finalise instructions ---\n' +
          finalisePrompt;
        // Finalise is a *compute* turn, not a control turn: it gets the full
        // toolset and a full `maxSteps` budget to do real work (writing
        // reports, generating links, calling APIs) and can rewrite the reply
        // wholesale. So it runs on the main model — the same one that just did
        // the turn — and never silently inherits `llm.auxModel`. Only an
        // explicit per-agent `finaliseModel` overrides it.
        const finaliseModel = resolveAuxModel(agentConfig.finaliseModel, resolved);
        const finaliseArgs = {
          model: wrapModel(finaliseModel.model),
          messages: [
            ...fullMessages,
            { role: 'assistant' as const, content: result.text },
            { role: 'user' as const, content: frameworkNote },
          ],
          // Main-turn temperature, for the same reason it gets the main model:
          // this pass does open-ended tool work and may rewrite the user-facing
          // reply, so it should behave like the turn it continues.
          temperature,
          maxRetries: 2,
          ...(maxTokens !== undefined ? { maxOutputTokens: maxTokens } : {}),
          ...(effectiveAbortSignal !== undefined ? { abortSignal: effectiveAbortSignal } : {}),
          ...finaliseToolOptions,
          onStepFinish: (step: StepView) => {
            const n = ++finaliseStepIndex;
            console.log(`[LLMExecutor] ── Finalise Step ${n} | finishReason: ${step.finishReason}`);
            const rawReasoning = step.reasoningText ?? undefined;
            const stepId = progressiveSteps ? makeStepId('finalise', n) : undefined;
            emitStep({
              id: stepId ?? crypto.randomUUID(),
              stage: progressiveSteps ? 'done' : undefined,
              sessionId: chatId ?? 'web',
              threadId: stepThreadId,
              timestamp: new Date().toISOString(),
              stepIndex: n,
              finishReason: step.finishReason,
              text: step.text || undefined,
              reasoning: normalizeReasoning(rawReasoning),
              toolCalls: step.toolCalls?.map((tc) => ({ toolName: tc.toolName, input: tc.input })),
              toolResults: mapStepToolResults(step),
              ragContext: chatId ? consumeRagContext(chatId) : undefined,
              agentId,
              specialistId: specialistId ?? orchestrationRunId,
              turnId,
              phase: 'finalise',
              ...extractUsage(step.usage),
              model: finaliseModel.modelString,
            });
          },
        };

        await guardAuxPass('finalise', finaliseModel, async () => {
          if (progressiveSteps) {
            await raceAbort(runStreamedGeneration(finaliseArgs, {
              sessionId: chatId ?? 'web',
              agentId,
              specialistId: specialistId ?? orchestrationRunId,
              turnId,
              phase: 'finalise',
              model: finaliseModel.modelString,
              makeStepId: (n) => makeStepId('finalise', n),
            }), turnCancel?.signal);
          } else {
            await raceAbort(generateText(finaliseArgs), turnCancel?.signal);
          }
        });
        if (replacementText !== undefined) {
          console.log(`[LLMExecutor] Finalise turn replaced the response (${replacementText.length} chars)`);
          cleanText = replacementText;
        }
      }

      // ── Todo check: if an incomplete todo list remains after the main turn (and
      // any finalise turn), give the agent one pass to continue or tidy up.
      // Not a hard requirement — doing nothing is valid. The response has not
      // been delivered yet; replace_final_response can update it if new results
      // are produced.
      //
      // NOTE: this is intentionally the *main-agent* todo scope: the chat's, or
      // the run's own for a scheduled run (#105). Specialists are scoped
      // separately (by their specialistId — see executeSpecialist and
      // runScheduledTask), so this load only ever sees the main agent's own list.
      // Do not change this to pick up specialist-written todos, or background
      // specialists will leak their lists into the main agent and get re-executed
      // here. A specialist run skips the check: the chat's list is its
      // supervisor's, and the check's note speaks to a user-facing reply.
      if (chatId && !specialistId && !effectiveAbortSignal?.aborted && !cancelRequested()) {
        const pendingList = todoManager.load(runScopeId ?? chatId);
        const pendingItems = todoManager.pendingItems(pendingList);
        // Pending todos alongside active background jobs are the EXPECTED state
        // of the delegate-and-reply pattern, not dropped work: when the jobs
        // finish, the batch dispatcher schedules a synthesis turn that sees the
        // list (volatile prompt) and resumes it. Nudging the model here caused
        // it to "reconcile" the contradiction by disowning work it had actually
        // done (walking back a successful spawn as never having happened), so
        // the check is suppressed entirely while jobs are in flight.
        // getRunningJobsForChat covers 'pending' + 'running', which includes
        // jobs spawned this very turn (created as 'pending').
        const activeJobs = pendingItems.length > 0
          ? await getRunningJobsForChat(chatId, runScopeId).catch(() => [])
          : [];
        if (pendingItems.length > 0 && activeJobs.length > 0) {
          console.log(`[LLMExecutor] Skipping todo-check: ${pendingItems.length} pending item(s) with ${activeJobs.length} background job(s) in flight — synthesis turn will resume`);
        }
        if (pendingItems.length > 0 && activeJobs.length === 0) {
          console.log(`[LLMExecutor] Incomplete todo list (${pendingItems.length} item(s)) — running todo-check turn`);
          let todoCheckStepIndex = 0;
          let todoCheckReplacementText: string | undefined;
          const todoCheckTools = {
            ...makeReplaceFinalResponseTool((text: string) => { todoCheckReplacementText = text; }),
          };
          const todoCheckNote =
            `Framework note (automated post-turn check, not a user message): your turn ended with ` +
            `${pendingItems.length} incomplete item(s) on your todo list:\n\n${todoManager.format(pendingList!)}\n\n` +
            `Facts, for grounding: no background specialist jobs are currently running for this conversation, ` +
            `so nothing will resume these items automatically. Every tool call shown in the conversation above ` +
            `did happen — do not claim work failed, or was not done, unless the conversation shows that.\n\n` +
            `An incomplete list can be perfectly fine (items intentionally deferred, a question posed to the user, ` +
            `work correctly handed off). If your response above already reflects the true state of the work, ` +
            `do nothing — finish without calling any tool, and the response is delivered as-is.\n\n` +
            `Only if the response is inaccurate or would mislead the user about what was and wasn't done, ` +
            `call \`replace_final_response\` to rewrite it. That tool OVERWRITES the whole response with the text ` +
            `you pass — it does not append to it — so pass the complete replacement reply, covering (1) what was ` +
            `completed, (2) what remains, (3) how the user can continue. Do NOT send just the correction, and do NOT ` +
            `attempt to continue the work here — there is not enough budget — and do not use any other tools.`;
          // Constrained "write a status update via one tool call" task — route
          // to the cheaper aux model unconditionally, and trim context to just
          // what it needs: the system prompt, the last user message (for
          // grounding), the draft response, and the todo-check note (which
          // already embeds the full todo list). Full turn history isn't
          // needed here — this is the single biggest context saving of the
          // three auxiliary turns.
          const todoCheckModel = resolveAuxModel(cfg.auxModel, resolved);
          const lastUserMessage = mappedMessages.findLast((m) => m.role === 'user');
          // Taken from before the turn-start state was added to it: this pass only
          // runs because the list changed since, and next to todoCheckNote's fresh
          // list the model would see two versions of it (#55). Render the state anew.
          const todoCheckVolatile = await buildVolatileSystem(chatId, { runScopeId });
          const todoCheckArgs = {
            model: wrapModel(todoCheckModel.model),
            messages: [
              fullMessages[0],
              { role: 'system' as const, content: todoCheckVolatile },
              ...(lastUserMessage ? [lastUserMessage] : []),
              { role: 'assistant' as const, content: cleanText },
              { role: 'user' as const, content: todoCheckNote },
            ],
            temperature: auxTemperature,
            maxRetries: 2,
            ...(maxTokens !== undefined ? { maxOutputTokens: maxTokens } : {}),
            ...(effectiveAbortSignal !== undefined ? { abortSignal: effectiveAbortSignal } : {}),
            tools: todoCheckTools,
            toolChoice: 'auto' as const,
            stopWhen: stepCountIs(3),
            onStepFinish: (step: StepView) => {
              const n = ++todoCheckStepIndex;
              console.log(`[LLMExecutor] ── Todo-Check Step ${n} | finishReason: ${step.finishReason}`);
              const rawReasoning = step.reasoningText ?? undefined;
              const stepId = progressiveSteps ? makeStepId('todo-check', n) : undefined;
              emitStep({
                id: stepId ?? crypto.randomUUID(),
                stage: progressiveSteps ? 'done' : undefined,
                sessionId: chatId ?? 'web',
                threadId: stepThreadId,
                timestamp: new Date().toISOString(),
                stepIndex: n,
                finishReason: step.finishReason,
                text: step.text || undefined,
                reasoning: normalizeReasoning(rawReasoning),
                toolCalls: step.toolCalls?.map((tc) => ({ toolName: tc.toolName, input: tc.input })),
                toolResults: mapStepToolResults(step),
                ragContext: chatId ? consumeRagContext(chatId) : undefined,
                agentId,
                specialistId: specialistId ?? orchestrationRunId,
                turnId,
                phase: 'todo-check',
                ...extractUsage(step.usage),
                model: todoCheckModel.modelString,
              });
            },
          };
          await guardAuxPass('todo-check', todoCheckModel, async () => {
            if (progressiveSteps) {
              await runStreamedGeneration(todoCheckArgs, {
                sessionId: chatId ?? 'web',
                agentId,
                specialistId: specialistId ?? orchestrationRunId,
                turnId,
                phase: 'todo-check',
                model: todoCheckModel.modelString,
                makeStepId: (n) => makeStepId('todo-check', n),
              });
            } else {
              await generateText(todoCheckArgs);
            }
          });
          if (todoCheckReplacementText !== undefined) {
            console.log(`[LLMExecutor] Todo-check turn replaced the response (${todoCheckReplacementText.length} chars)`);
            cleanText = todoCheckReplacementText;
          }
        }
      }

      const finalText = await this.finalizeResponseWithSpecialists(cleanText, chatId, showThinking, turnJobIds, !!specialistId);
      return { type: 'text', text: finalText, result, provider: resolved.modelString, turnId, responseMessages: result.response?.messages, compaction: compactionBasis(resolved, result, finalText) };
    };

    const errors: string[] = [];
    // Providers whose remaining fallback entries should be skipped after a
    // provably deterministic (non-retryable) failure from that provider.
    const skipProviders = new Set<string>();

    try {
      try {
        return await tryGenerate(primary);
      } catch (error) {
        // Don't burn the fallback chain on an abort — every fallback would fail
        // instantly against the same already-aborted signal and the real reason
        // would be buried under an "all models failed" report.
        if (effectiveAbortSignal?.aborted) throw error;
        if (error instanceof Error && error.name === 'AbortError') throw error;
        const { message, tag, skipSameProvider } = classifyError(error);
        errors.push(`${primary.modelString}: ${message}${tag ? ` (${tag})` : ''}`);
        console.error(`[LLMExecutor] Model ${primary.modelString} failed:`, message);
        if (skipSameProvider) {
          const provider = parseModelString(primary.modelString)?.provider;
          if (provider) skipProviders.add(provider);
        }
      }

      for (const fallback of fallbacks) {
        const fallbackProvider = parseModelString(fallback.modelString)?.provider;
        if (fallbackProvider && skipProviders.has(fallbackProvider)) {
          errors.push(`${fallback.modelString}: skipped (same provider as a non-retryable failure above)`);
          console.log(`[LLMExecutor] Skipping fallback ${fallback.modelString} — same provider as a non-retryable failure`);
          continue;
        }
        try {
          console.log(`[LLMExecutor] Trying fallback: ${fallback.modelString}...`);
          return await tryGenerate(fallback);
        } catch (fallbackError) {
          if (effectiveAbortSignal?.aborted) throw fallbackError;
          if (fallbackError instanceof Error && fallbackError.name === 'AbortError') throw fallbackError;
          const { message, tag, skipSameProvider } = classifyError(fallbackError);
          errors.push(`${fallback.modelString}: ${message}${tag ? ` (${tag})` : ''}`);
          console.error(`[LLMExecutor] Fallback ${fallback.modelString} failed:`, message);
          if (skipSameProvider && fallbackProvider) skipProviders.add(fallbackProvider);
        }
      }

      const allFailed = `[LLM] All models failed:\n${errors.map(e => `  - ${e}`).join('\n')}`;
      // Persist an error step so the turn is explained in review rather than
      // silently producing no reply.
      emitStep({
        id: crypto.randomUUID(),
        sessionId: chatId ?? 'web',
        threadId: stepThreadId,
        timestamp: new Date().toISOString(),
        stepIndex: 0,
        finishReason: 'error',
        agentId,
        specialistId: specialistId ?? orchestrationRunId,
        turnId,
        phase: 'main',
        errorMessage: allFailed,
      });
      throw new Error(allFailed);
    } catch (error) {
      // A force `/cancel` aborts the signal mid-generation, which surfaces as an
      // AbortError. That is a requested outcome, not a failure: return a normal
      // response so the caller still persists an assistant row and replies.
      // Without it the user's message would sit in history with no answer, and
      // the next turn would redo (or hallucinate) the abandoned work.
      // Keyed on our own state rather than the error's shape: providers wrap
      // aborts inconsistently, and a missed match here would surface a
      // user-requested stop as "all language models failed".
      if (turnCancel && chatId && turnCancellation.requested(chatId) === 'force') {
        console.log(`[LLMExecutor] Turn ${turnId} force-cancelled for chat ${chatId}.`);
        return {
          type: 'text',
          text: '⏹ Stopped. Anything already finished stands; the step that was in flight was dropped.',
          provider: primary.modelString,
          turnId,
          cancelled: true,
        };
      }
      throw error;
    } finally {
      if (ownController && specialistId) {
        cancellationRegistry.unregister(specialistId);
      }
      if (turnCancel && chatId) {
        turnCancellation.unregister(chatId, turnId);
        emitTurn({ id: crypto.randomUUID(), kind: 'end', chatId, turnId, agentId, timestamp: new Date().toISOString() });
      }
    }
  }
}

export const llmExecutor = new LLMExecutor();
