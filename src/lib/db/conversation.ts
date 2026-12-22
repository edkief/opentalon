import { randomUUID } from 'node:crypto';
import { db } from './index';
import { conversationSteps, conversations, type NewConversation } from './schema';
import { and, asc, count, desc, eq, inArray, sql } from 'drizzle-orm';
import { emitConversationMessage, emitStep } from '../agent/log-bus';
import { pgSafe, pgSafeText } from './pg-safe';

export async function addMessage(
  chatId: string,
  // Conversation identity (threads.id), distinct from the routing chatId above.
  // Required rather than optional so the compiler enumerates every writer —
  // this ticket's whole review question is whether any were missed, and a
  // silently-omitted threadId only surfaces as lost history when reads flip in
  // #45. Root threads pass their chatId verbatim.
  threadId: string,
  messageId: number,
  role: 'user' | 'assistant' | 'system',
  content: string,
  agentId: string,
  tokens?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
    model?: string;
  },
  turnId?: string,
  // The turn's AI SDK response.messages (tool-call/result parts), replayed
  // into the prompt on later turns. See src/lib/agent/turn-parts.ts.
  parts?: unknown[],
): Promise<void> {
  // Tool output in `parts` (and occasionally the reply text) can hold NUL
  // bytes or split surrogates that Postgres rejects (#83).
  content = pgSafeText(content);
  if (parts !== undefined) parts = pgSafe(parts);

  const base: NewConversation = {
    chatId,
    threadId,
    messageId,
    role,
    content,
    agentId,
    ...(turnId !== undefined && { turnId }),
    ...(tokens?.inputTokens !== undefined && { inputTokens: tokens.inputTokens }),
    ...(tokens?.outputTokens !== undefined && { outputTokens: tokens.outputTokens }),
    ...(tokens?.cacheReadTokens !== undefined && { cacheReadTokens: tokens.cacheReadTokens }),
    ...(tokens?.cacheWriteTokens !== undefined && { cacheWriteTokens: tokens.cacheWriteTokens }),
    ...(tokens?.reasoningTokens !== undefined && { reasoningTokens: tokens.reasoningTokens }),
    ...(tokens?.model !== undefined && { model: tokens.model }),
  };

  // Full row first. If it can't be stored and it carried `parts`, store the
  // reply without them so the turn keeps its answer (#84): later turns lose
  // the tool replay for this one turn, not the reply itself.
  let inserted: { id: number; createdAt: Date } | undefined;
  let lastError: unknown;
  const attempts = parts !== undefined ? [{ ...base, parts }, base] : [base];
  for (const [i, message] of attempts.entries()) {
    try {
      [inserted] = await db
        .insert(conversations)
        .values(message)
        .returning({ id: conversations.id, createdAt: conversations.createdAt });
      break;
    } catch (error) {
      lastError = error;
      if (i < attempts.length - 1) {
        console.warn(
          `[DB] Failed to add message with parts (turn ${turnId ?? '-'}); retrying without them:`,
          dbCause(error),
        );
      }
    }
  }

  if (inserted) {
    emitConversationMessage({
      id: randomUUID(),
      rowId: inserted.id,
      chatId,
      agentId,
      messageId,
      role,
      content,
      createdAt: inserted.createdAt.toISOString(),
      turnId,
    });
    return;
  }

  console.error('[DB] Failed to add message:', lastError);
  // Make a lost reply visible on the turn, not only in the log (#84): an error
  // step, like the "all models failed" one in llm-executor. It streams live
  // over SSE even if the database is down, and is stored when it isn't.
  if (role === 'assistant' && turnId) {
    emitStep({
      id: randomUUID(),
      sessionId: chatId,
      threadId,
      timestamp: new Date().toISOString(),
      stepIndex: 0,
      finishReason: 'error',
      agentId,
      turnId,
      phase: 'main',
      ...(tokens?.model !== undefined && { model: tokens.model }),
      errorMessage: `Reply could not be stored: ${dbCause(lastError)}`,
    });
  }
}

/** The database's own message: drizzle wraps it as "Failed query: <sql>" with the reason in `cause`. */
function dbCause(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return cause instanceof Error ? cause.message : String(cause);
}

/** Rows that are sent to the model: neither archived nor replaced by a summary (#110). */
const inPrompt = (chatId: string, agentId: string) =>
  and(
    eq(conversations.chatId, chatId),
    eq(conversations.agentId, agentId),
    eq(conversations.active, true),
    eq(conversations.compacted, false),
  );

export async function getConversationHistory(
  chatId: string,
  agentId: string,
  limit: number = 5,
): Promise<NewConversation[]> {
  try {
    const messages = await db
      .select()
      .from(conversations)
      .where(inPrompt(chatId, agentId))
      .orderBy(desc(conversations.createdAt), desc(conversations.id))
      .limit(limit);

    // Return in chronological order (oldest first)
    return messages.reverse();
  } catch (error) {
    console.error('[DB] Failed to get conversation history:', error);
    return [];
  }
}

export type HistoryRow = typeof conversations.$inferSelect;

/** Every row a compaction has to account for, oldest first. Throws, unlike {@link getConversationHistory}. */
export async function getRowsToCompact(chatId: string, agentId: string): Promise<HistoryRow[]> {
  return db
    .select()
    .from(conversations)
    .where(inPrompt(chatId, agentId))
    .orderBy(asc(conversations.createdAt), asc(conversations.id));
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Makes a `/new` or `/reset` and a compaction of the same chat take turns.
 * Without it, a clear that waits on the compaction's row locks would not see the
 * summary row inserted meanwhile, and leave it behind in the new conversation.
 */
const lockChatHistory = (tx: Tx, chatId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`history:${chatId}`}))`);

export interface SummaryRow {
  chatId: string;
  threadId: string;
  agentId: string;
  content: string;
  tokens?: Parameters<typeof addMessage>[6];
}

/**
 * Replaces `rows` (the oldest part of a history) with one summary row, in one
 * transaction. Returns false, changing nothing, when any of them is no longer in
 * the prompt: the conversation was cleared while the summary was being written.
 */
export async function replaceWithSummary(
  rows: readonly Pick<HistoryRow, 'id' | 'createdAt'>[],
  summary: SummaryRow,
): Promise<boolean> {
  const { chatId, threadId, agentId, tokens } = summary;
  const content = pgSafeText(summary.content);
  // History is ordered by time. Just before the last row it replaces puts the
  // summary ahead of everything kept, including messages that arrived meanwhile.
  const createdAt = new Date(rows[rows.length - 1].createdAt.getTime() - 1);

  const inserted = await db.transaction(async (tx) => {
    await lockChatHistory(tx, chatId);
    const ids = rows.map((r) => r.id);
    const current = await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(inPrompt(chatId, agentId), inArray(conversations.id, ids)))
      .for('update');
    if (current.length !== ids.length) return undefined;

    await tx.update(conversations).set({ compacted: true }).where(inArray(conversations.id, ids));
    const [row] = await tx
      .insert(conversations)
      .values({ chatId, threadId, agentId, messageId: 0, role: 'user', content, createdAt, ...tokens })
      .returning({ id: conversations.id });
    return row;
  });
  if (!inserted) return false;

  emitConversationMessage({
    id: randomUUID(),
    rowId: inserted.id,
    chatId,
    agentId,
    messageId: 0,
    role: 'user',
    content,
    createdAt: createdAt.toISOString(),
  });
  return true;
}

/** A turn's active rows (user, assistant with its `parts`), oldest first. */
export async function getTurnMessages(turnId: string): Promise<NewConversation[]> {
  return db
    .select()
    .from(conversations)
    .where(and(eq(conversations.turnId, turnId), eq(conversations.active, true)))
    .orderBy(asc(conversations.createdAt), asc(conversations.id));
}

// Reset archives rows (active = false) rather than deleting them: the agent
// stops loading them as context, but the data stays in the DB for
// analytics/troubleshooting and the Thought Stream history.
export async function clearConversationForAgent(chatId: string, agentId: string): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await lockChatHistory(tx, chatId);
      await tx
        .update(conversations)
        .set({ active: false })
        .where(
          and(
            eq(conversations.chatId, chatId),
            eq(conversations.agentId, agentId),
            eq(conversations.active, true),
          ),
        );
    });
  } catch (error) {
    console.error('[DB] Failed to clear conversation:', error);
  }
}

export async function clearConversation(chatId: string): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await lockChatHistory(tx, chatId);
      await tx
        .update(conversations)
        .set({ active: false })
        .where(and(eq(conversations.chatId, chatId), eq(conversations.active, true)));
    });
  } catch (error) {
    console.error('[DB] Failed to clear conversation for chat:', error);
  }
}

export interface LastTurnContextSize {
  /**
   * Provider-reported input tokens for the FINAL step of the last completed
   * turn — the size of the full context the model actually saw on its last
   * call (system prompt + history + RAG + tools). Same source `/compact`
   * reports as `beforeTokens` (a single LLM call, not a sum across steps).
   * `null` when no turn has been recorded yet — callers should fall back to a
   * local estimate.
   *
   * NOTE: we deliberately do NOT read `conversations.inputTokens` here. That
   * column holds `totalUsage.inputTokens` — the SUM of `inputTokens` across
   * every step of the turn (see `src/lib/agent/types.ts:113-128` and
   * `src/lib/telegram/message.ts:205-210`), which double-counts because each
   * step re-sends the growing context. The right source for "context size" is
   * a single step — specifically the final one — which lives in
   * `conversation_steps.inputTokens`.
   */
  tokens: number | null;
  /** Number of history rows currently sent to the model. */
  messageCount: number;
}

/**
 * Look up the most recent step's `inputTokens` plus the active row count for
 * a chat/agent pair. Used by `/status` to show the current context size —
 * consistent with `/compact`, which reads `result.usage.inputTokens` from its
 * single LLM call (`src/lib/agent/compactor.ts:139`).
 *
 * Two cheap queries in parallel. `conversation_steps` is bounded by the
 * `chat_agent_created_idx` composite index; `conversations` by the same.
 */
export async function getLastTurnContextSize(
  chatId: string,
  agentId: string,
): Promise<LastTurnContextSize> {
  try {
    const [lastStep, countRow] = await Promise.all([
      db
        .select({ inputTokens: conversationSteps.inputTokens })
        .from(conversationSteps)
        .where(
          and(
            eq(conversationSteps.chatId, chatId),
            eq(conversationSteps.agentId, agentId),
          ),
        )
        .orderBy(desc(conversationSteps.createdAt))
        .limit(1),
      db
        .select({ value: count() })
        .from(conversations)
        .where(inPrompt(chatId, agentId)),
    ]);

    return {
      tokens: lastStep[0]?.inputTokens ?? null,
      messageCount: Number(countRow[0]?.value ?? 0),
    };
  } catch (error) {
    console.error('[DB] Failed to get last turn context size:', error);
    return { tokens: null, messageCount: 0 };
  }
}
