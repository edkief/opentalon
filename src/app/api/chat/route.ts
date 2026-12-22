import { NextRequest, NextResponse } from 'next/server';
import { llmExecutor } from '@/lib/agent';
import { isChatText } from '@/lib/agent/types';
import { addMessage, getActiveAgent } from '@/lib/db';
import type { Message } from '@/lib/agent/types';
import { buildTurnParts } from '@/lib/agent/turn-parts';
import { extractUsage } from '@/lib/agent/usage';
import { getBuiltInTools, getRegisteredTools, getWorkspaceDir, getSkillsSummary } from '@/lib/tools';
import { applyAgentToolFilter } from '@/lib/tools/apply-agent-filter';
import { createSpecialistTools } from '@/lib/agent/specialist';
import { compactAfterTurn, loadTurnHistory } from '@/lib/agent/compactor';
import { dispatchTurnSpecialists } from '@/lib/agent/specialist-batch';
import { resolveApproval } from '@/lib/agent/hitl';
import { agentRegistry } from '@/lib/soul';
import { configManager } from '@/lib/config';
import { ensureThread, webThread } from '@/lib/threads';
import { parseChatCommand, runChatCommand } from '@/lib/commands';
import type { ToolSet } from 'ai';
import { canonicalToolNames } from '@/lib/tools/tool-names';

export const dynamic = 'force-dynamic';

function getToolAllowlist(): Set<string> | '*' {
  const cfg = configManager.get().tools;
  const val = cfg?.allowlist ?? process.env.TOOL_ALLOWLIST?.trim();
  if (!val) return new Set();
  if (val === '*') return '*';
  if (Array.isArray(val)) return canonicalToolNames(val);
  return canonicalToolNames(String(val).split(',').map((s) => s.trim()).filter(Boolean));
}

// Auto-approve allowlisted tools; silently deny dangerous ones (no interactive UI in web chat).
// Shared by the native tools and, for an agent that runs in pi, its gated tool calls (#93).
async function webApproval(approvalId: string, toolName: string): Promise<void> {
  const toolAllowlist = getToolAllowlist();
  const allowed = toolAllowlist === '*' || toolAllowlist.has(toolName);
  setImmediate(() => resolveApproval(approvalId, allowed));
}

async function buildWebTools(chatId: string, threadId: string, agentId: string, turnJobIds: Set<string>, turnId: string): Promise<ToolSet> {
  const agentCfg = agentRegistry.getSoulManager(agentId).getConfig();
  const sendApprovalRequest = webApproval;

  const [builtInTools, mcpTools] = await Promise.all([
    Promise.resolve(getBuiltInTools({
      sendApprovalRequest,
      chatId: chatId,
      memoryScope: 'private',
      sendMessage: async (_chatId: string, _text: string) => {},
      allowedSkills: agentCfg.allowedSkills ?? null,
      allowedWorkflows: agentCfg.allowedWorkflows ?? null,
    })),
    getRegisteredTools({ sendApprovalRequest }),
  ]);

  const merged = { ...builtInTools, ...mcpTools };

  // Per-agent tool filter — shared with telegram/tools.ts and email/tools.ts
  // so all three channels apply the per-agent allowlist identically.
  const allTools = applyAgentToolFilter(merged, agentCfg.tools);

  const specialistTools = createSpecialistTools(0, allTools, chatId, agentId, undefined, turnJobIds, turnId, threadId, sendApprovalRequest);

  return { ...allTools, ...specialistTools };
}

export async function POST(req: NextRequest) {
  // Set once the turn has a job set; run in the `finally`, after the reply is
  // stored, so a synthesis turn finds the answer in the transcript (#101).
  let dispatchJobs: (() => Promise<void>) | undefined;
  try {
    const body = await req.json();
    const { message, context, chatId: rawChatId, agentId: rawAgentId, threadId: rawThreadId } = body as {
      message?: string;
      context?: string;
      chatId?: string;
      agentId?: string;
      threadId?: string;
    };

    if (!message) {
      return NextResponse.json({ error: 'Message is required' }, { status: 400 });
    }

    // Falls back to the request's chatId (itself defaulting to 'web'), so each
    // existing dashboard conversation keeps its own thread rather than merging.
    const resolved = webThread(rawThreadId, rawChatId);
    const { threadId } = resolved;
    const chatId = resolved.chatId;
    await ensureThread(resolved);
    const requestedAgentId = rawAgentId?.trim();
    let agentId = (requestedAgentId && agentRegistry.agentExists(requestedAgentId))
      ? requestedAgentId
      : await getActiveAgent(chatId);

    // Slash commands are harness operations, not conversation: they run here
    // and never reach the model, matching the Telegram channel where grammY's
    // command router intercepts them before the message handler. Unrecognised
    // slashes (a file path, a regex) fall through as an ordinary message.
    // Nothing is persisted — Telegram doesn't record commands either, and a
    // '/status' dump in history would be dead weight in every later prompt.
    let turnText = message;
    const command = parseChatCommand(message);
    if (command) {
      const outcome = await runChatCommand(command, {
        chatId,
        threadId,
        agentId,
        // Dashboard chats are 1-1, so memories default to 'private' — the same
        // scope the turn below runs with.
        chatType: 'private',
      });
      if (!outcome.route) {
        return NextResponse.json({
          command: command.name,
          text: outcome.text ?? '',
          activeAgentId: outcome.activeAgentId,
          chatId,
          threadId,
        });
      }
      // `/agent <name> <request>` — run this one turn as the named agent
      // without switching the chat's active agent.
      agentId = outcome.route.agentId;
      turnText = outcome.route.message;
    }

    const turnJobIds = new Set<string>();
    const turnAgentId = agentId;
    const turnRequest = turnText;
    dispatchJobs = () => dispatchTurnSpecialists({ chatId, agentId: turnAgentId, turnJobIds, originalRequest: turnRequest });
    // One turn id groups the user message, intermediate steps, the reply, and
    // any specialists spawned along the way. Generated before tool building so
    // spawn_specialist can stamp it onto specialist runs.
    const turnId = crypto.randomUUID();

    const [tools, history, skillsSummary] = await Promise.all([
      buildWebTools(chatId, threadId, agentId, turnJobIds, turnId),
      loadTurnHistory(chatId, agentId),
      getSkillsSummary(),
    ]);

    const messages: Message[] = [
      ...history.map((m) => ({
        role: m.role as Message['role'],
        content: m.content,
        ...(m.parts ? { parts: m.parts as Message['parts'] } : {}),
      })),
      { role: 'user', content: turnText },
    ];

    await addMessage(chatId, threadId, 0, 'user', turnText, agentId, undefined, turnId);

    const skillsContext = skillsSummary
      ? `\n\nAvailable skills (use skill_get to read full instructions before running):\n${skillsSummary}`
      : '\n\nNo skills saved yet.';

    const response = await llmExecutor.chat({
      messages,
      context: context ?? `Web chat. Agent workspace: ${getWorkspaceDir()} (use this as the base for all file paths). Skills are stored in ${getWorkspaceDir()}/skills/.${skillsContext}`,
      chatId,
      threadId,
      memoryScope: 'private',
      agentId,
      tools,
      turnJobIds,
      turnId,
      userInitiated: true,
      sendApprovalRequest: webApproval,
    });

    if (!isChatText(response)) {
      return NextResponse.json({ error: 'No response generated' }, { status: 500 });
    }

    await addMessage(chatId, threadId, 0, 'assistant', response.text, agentId, {
      ...extractUsage(response.result?.totalUsage ?? response.result?.usage),
      model: response.provider,
    }, response.turnId ?? turnId, buildTurnParts(response.responseMessages));

    // Not awaited: the reply goes out now, and the next turn waits for it in loadTurnHistory.
    void compactAfterTurn({ chatId, threadId, agentId, basis: response.compaction });

    return NextResponse.json({ text: response.text, chatId, threadId });
  } catch (error) {
    console.error('[Chat API] Error:', error);
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.startsWith('[Config]')) {
      return NextResponse.json({ error: 'Configuration invalid', detail: msg }, { status: 503 });
    }
    return NextResponse.json({ error: 'Failed to generate response' }, { status: 500 });
  } finally {
    await dispatchJobs?.();
  }
}

export async function GET() {
  return NextResponse.json({
    status: 'ok',
    message: 'Chat API endpoint. POST with { message, chatId? }',
  });
}
