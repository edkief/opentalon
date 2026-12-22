import type { Context } from 'grammy';
import { llmExecutor } from '../agent';
import { schedulerService } from '../scheduler';
import { addMessage, getActiveAgent, recordPendingTurn, clearPendingTurn } from '../db';
import { enqueueForTurn, hasQueuedTurn } from '../concurrency/turn-queue';
import { ensureThread, telegramThread } from '../threads';
import { configManager } from '../config';
import { getPendingUserInputsByChatId, resolveUserInput } from '../db/user-inputs';
import { getWorkspaceDir, getSkillsSummary } from '../tools';
import { isChatText } from '../agent/types';
import type { Message, MessageImage } from '../agent/types';
import { buildTurnParts } from '../agent/turn-parts';
import { extractUsage } from '../agent/usage';
import { compactAfterTurn, loadTurnHistory } from '../agent/compactor';
import type { CompactionBasis } from '../agent/compaction-plan';
import { dispatchTurnSpecialists } from '../agent/specialist-batch';
import { telegramCompactionReporter } from './compaction-notice';
import { escapeHtml } from './format';
import { replyChunked } from './send';
import { isTelegramConnectionError, logTelegramDeliveryFailure } from './errors';
import { chatModelPins, getScope, isOwner } from './state';
import { buildTools } from './tools';
import {
  MediaGroupBuffer,
  attachmentSettings,
  buildAttachmentNote,
  downloadAttachments,
  extractAttachments,
  loadVisionImages,
  type InboundAttachment,
} from './attachments';

const FALLBACK_ERROR_MESSAGE = "My brain is a bit foggy right now, give me a second...";

/**
 * A speaker annotation identifying who just sent this message, prepended to the
 * text so the agent can tell people apart in group chats where several users
 * share one chat_id. Deliberately not shaped like an email/forward header
 * (e.g. "From: ..."): models tend to read that as quoted third-party content
 * and start talking about "the user" instead of replying to them directly.
 * Only used in shared (group) scope — in a private DM there's no one to
 * disambiguate, so the annotation is dropped to avoid the same misreading.
 */
function senderPrefix(from: NonNullable<Context['message']>['from'] | undefined): string {
  if (!from) return '';
  const displayName = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  const handle = from.username ? `@${from.username}` : '';
  const label = [displayName, handle].filter(Boolean).join(' ');
  const who = label ? `${label} (id: ${from.id})` : `id: ${from.id}`;
  return `[Speaking now: ${who} — reply to them directly as "you"]`;
}

type TelegramMessage = NonNullable<Context['message']>;

/** One incoming message that may start a turn: its text (or caption) and files. */
interface Inbound {
  ctx: Context;
  message: TelegramMessage;
  text: string;
  attachments: InboundAttachment[];
}

/** Album items wait here briefly so the whole album becomes one turn (#97). */
const albums = new MediaGroupBuffer<Inbound>(1500, (_key, items) => {
  const [first] = items;
  handleInbound({
    ...first,
    text: items.map((i) => i.text).filter(Boolean).join('\n\n'),
    attachments: items.flatMap((i) => i.attachments),
    // A reply-to-bot on any item counts for the group-chat rule.
    message: items.find((i) => i.message.reply_to_message)?.message ?? first.message,
  }).catch((err) => console.error('[Telegram Handler] Album turn failed:', err));
});

export async function handleMessage(ctx: Context): Promise<void> {
  const chat = ctx.chat;
  const message = 'message' in ctx ? ctx.message : undefined;
  if (!message || !chat) {
    return;
  }

  // Don't respond to commands
  if (message.text?.startsWith('/')) {
    return;
  }

  const attachments = attachmentSettings().enabled ? extractAttachments(message) : [];
  const text = message.text ?? message.caption ?? '';
  if (!text && attachments.length === 0) {
    return;
  }

  // Only respond to the configured owner
  if (!isOwner(message.from?.id)) {
    return;
  }

  const inbound: Inbound = { ctx, message, text, attachments };
  if (message.media_group_id && attachments.length > 0) {
    albums.add(`${chat.id}:${message.media_group_id}`, inbound);
    return;
  }
  await handleInbound(inbound);
}

async function handleInbound({ ctx, message, text, attachments }: Inbound): Promise<void> {
  const chat = message.chat;

  // In groups: require a @mention or a reply to one of the bot's messages
  if (chat.type === 'group' || chat.type === 'supergroup') {
    const me = ctx.me;
    const isMention = new RegExp(`@${me.username}`, 'i').test(text);
    const isReplyToBot = message.reply_to_message?.from?.id === me.id;
    if (!isMention && !isReplyToBot) {
      return;
    }
  }

  const chatId = String(chat.id);
  const messageId = message.message_id ?? 0;
  const scope = getScope(chat.type, chatId);

  // Save the files and describe them to the agent (#97).
  let body = text;
  let images: MessageImage[] | undefined;
  if (attachments.length > 0) {
    const settings = attachmentSettings();
    const saved = await downloadAttachments(ctx.api, getWorkspaceDir(), chatId, attachments, settings);
    if (!text && saved.every((a) => !a.path)) {
      const reasons = saved.map((a) => `• ${a.fileName ?? a.kind.replace('_', ' ')}: ${a.error ?? 'unknown error'}`).join('\n');
      await ctx.reply(`📎 I couldn't save what you sent:\n${reasons}`).catch(() => {});
      return;
    }
    body = [text, buildAttachmentNote(saved)].filter(Boolean).join('\n\n');
    if (settings.vision) {
      const loaded = await loadVisionImages(saved);
      if (loaded.length) images = loaded;
    }
  }

  // If a request_guidance call is blocked waiting on this chat, treat this
  // message as the answer rather than starting an unrelated new turn.
  const pendingGuidance = await getPendingUserInputsByChatId(chatId);
  if (pendingGuidance.length > 0) {
    const oldest = pendingGuidance.reduce((a, b) => (a.createdAt < b.createdAt ? a : b));
    await resolveUserInput(oldest.id, body);
    await ctx.reply('👍 Got it, passing that along...');
    return;
  }

  const agentId = await getActiveAgent(chatId);
  // Resolve the thread and make sure its row exists before any writer runs.
  const resolved = telegramThread(chat, message);
  await ensureThread(resolved);
  await executeTurn(ctx, { chatId, threadId: resolved.threadId, messageId, from: message.from, text: body, images, scope, agentId });
}

/** Everything a single agent turn needs, independent of how it was triggered. */
export interface TurnParams {
  chatId: string;
  /**
   * Conversation identity for this turn (threads.id). Callers that have not
   * resolved a thread omit it and fall back to chatId — the root-thread id.
   */
  threadId?: string;
  messageId: number;
  from: NonNullable<Context['message']>['from'] | undefined;
  text: string;
  /**
   * Images the user sent with this message (#97), shown to the model on this
   * turn only; `text` already carries the note about where they were saved.
   */
  images?: MessageImage[];
  scope: ReturnType<typeof getScope>;
  /** Agent to run this turn as — the chat's active agent, or a one-off override. */
  agentId: string;
  /**
   * When set, the reply is prefixed to signal a non-active agent answered
   * (used for one-off `/agent <id> <request>` routing).
   */
  attributionLabel?: string;
  /**
   * When set (and different from agentId), a short breadcrumb of this turn is
   * written into that agent's thread so the chat's active agent stays coherent
   * about the one-off detour it didn't run.
   */
  breadcrumbAgentId?: string;
}

/**
 * Queues one LLM turn for a given agent and resolves when it has finished.
 * Split out from handleMessage so the `/agent <id> <request>` command can route
 * a single request to a chosen agent without changing the chat's active agent.
 *
 * User turns run one at a time per chat (#99). A turn loads the transcript when
 * it starts and stores its answer when it ends, so two overlapping turns would
 * both see the first question unanswered and both work on it. They have a lane
 * of their own: scheduled and synthesis turns hold the chat's default lane for
 * their whole run, and the user must not wait for those. (Background specialists
 * run in their own process-wide slots, #103.)
 *
 * Anything a running turn may be blocked on (a guidance answer, an approval
 * button, /cancel) is handled before this point and must never be queued here.
 */
export async function executeTurn(ctx: Context, params: TurnParams): Promise<void> {
  const key = { chatId: params.chatId, threadId: params.threadId ?? params.chatId };
  // 👌 = received, waiting for the turn in progress; 👀 replaces it at the start.
  const ack = hasQueuedTurn(key, 'user')
    ? ctx.react('👌').then(() => {}, () => {})
    : Promise.resolve();

  // One turn id groups the user message, intermediate steps, the reply, and
  // any specialists spawned along the way.
  const turnId = crypto.randomUUID();

  // Annotate the sender only in shared (group) chats, where several people
  // funnel through one chat_id and the agent needs to tell them apart. In a
  // private DM it's always the same person, so we skip it — the annotation
  // otherwise reads like a quoted header and nudges the model into
  // third-person ("if the user wants...") instead of talking to them.
  const prefix = params.scope === 'shared' ? senderPrefix(params.from) : '';
  const userContent = prefix ? `${prefix}\n\n${params.text}` : params.text;

  // Crash recovery: record the turn as in-flight while it waits, not once it
  // starts, or a restart would silently drop every message still in the queue.
  // Cleared in runTurn's `finally` on completion (success or handled error); a
  // row that outlives the process marks a turn to resume on startup. The user
  // message and its steps (persisted as they complete) supply everything needed
  // to replay it. Not awaited here: nothing may come between the check above and
  // taking a place in the queue, or messages could swap order.
  const recorded = configManager.get().llm?.resumeTurnsOnRestart === true
    ? recordPendingTurn({
        turnId,
        chatId: params.chatId,
        // Resuming into the wrong thread would replay a stale prompt into the
        // wrong transcript, so the thread is part of the recovery record.
        threadId: key.threadId,
        agentId: params.agentId,
        messageId: params.messageId,
        scope: params.scope,
        userContent,
        modelOverride: chatModelPins.get(params.chatId) ?? null,
      })
    : undefined;

  await enqueueForTurn(key, async () => {
    const basis = await runTurn(ctx, params, { turnId, userContent, ack, recorded });
    // Still in the queue: a message sent before this ends starts on the compacted
    // history (#110). After runTurn, so the turn's recovery record is gone and a
    // restart from here on can't answer the same message twice.
    await compactAfterTurn({ ...key, agentId: params.agentId, basis, reporter: telegramCompactionReporter(params.chatId) });
  }, 'user');
}

/** What executeTurn settles when a message arrives, before its turn can start. */
interface QueuedTurn {
  turnId: string;
  /** The message as shown to the model and stored, incl. any sender prefix. */
  userContent: string;
  /** Settles once the "waiting" reaction, if any, has been sent. Never rejects. */
  ack: Promise<void>;
  /** The crash-recovery record being written; undefined when recovery is off. */
  recorded: Promise<void> | undefined;
}

/** Resolves, when the turn was answered, to what a compaction after it needs. */
async function runTurn(ctx: Context, params: TurnParams, queued: QueuedTurn): Promise<CompactionBasis | undefined> {
  const { chatId, messageId, text, scope, agentId: activeAgent, attributionLabel, breadcrumbAgentId } = params;
  const { turnId, userContent, ack, recorded } = queued;
  const threadId = params.threadId ?? chatId;

  ack.then(() => ctx.react('👀')).catch(() => {});
  ctx.replyWithChatAction('typing').catch(() => {});
  const typingInterval = setInterval(() => {
    ctx.replyWithChatAction('typing').catch(() => {});
  }, 4000);

  // Jobs this turn spawns; the ones not delivered into it go to synthesis in
  // the `finally`, after the reply is stored (#101).
  const turnJobIds = new Set<string>();
  try {
    const [tools, history, skillsSummary] = await Promise.all([
      buildTools(ctx, chatId, scope, turnJobIds, turnId, activeAgent),
      loadTurnHistory(chatId, activeAgent),
      getSkillsSummary(),
    ]);

    const messages: Message[] = [
      ...history.map((m) => ({
        role: m.role as Message['role'],
        content: m.content,
        ...(m.parts ? { parts: m.parts as Message['parts'] } : {}),
      })),
      { role: 'user', content: userContent, ...(params.images?.length ? { images: params.images } : {}) },
    ];

    // Save user message before LLM runs so the chat appears in the dashboard immediately
    await addMessage(chatId, threadId, messageId, 'user', userContent, activeAgent, undefined, turnId).catch(err => {
      console.error('[DB] Failed to store user message:', err);
    });

    const skillsContext = skillsSummary
      ? `\n\nAvailable skills (use skill_get to read full instructions before running):\n${skillsSummary}`
      : '\n\nNo skills saved yet.';

    const response = await llmExecutor.chat({
      messages,
      context: `Telegram chat_id: ${chatId}. Agent workspace: ${getWorkspaceDir()} (use this as the base for all file paths). Skills are stored in ${getWorkspaceDir()}/skills/. Generated files (images, audio, etc.) should be saved to the workspace dir. Shell env vars available in run_shell: TELEGRAM_CHAT_ID, TELEGRAM_BOT_TOKEN.${skillsContext}`,
      memoryScope: scope,
      chatId,
      threadId,
      tools,
      agentId: activeAgent,
      modelOverride: chatModelPins.get(chatId),
      turnJobIds,
      turnId,
      userInitiated: true,
    });

    if (!isChatText(response)) {
      await ctx.reply(FALLBACK_ERROR_MESSAGE);
      return;
    }

    // A tool-only turn with no text summary must still persist an assistant
    // row — otherwise history keeps a dangling user message and the next turn
    // re-does (or hallucinates) the work.
    const replyText = response.text.trim() || '✅ Done.';

    // One-off routing: signal which non-active agent produced this reply, since
    // the chat's active agent is unchanged and would otherwise be assumed.
    const outbound = attributionLabel ? `🤖 ${attributionLabel}:\n\n${replyText}` : replyText;
    await replyChunked(ctx, outbound);

    // Awaited, like the breadcrumb below: the next queued turn loads the
    // transcript as soon as this one ends, and must find the answer in it.
    await addMessage(chatId, threadId, messageId, 'assistant', replyText, activeAgent, {
      ...extractUsage(response.result?.totalUsage ?? response.result?.usage),
      model: response.provider,
    }, response.turnId ?? turnId, buildTurnParts(response.responseMessages)).catch(err => {
      console.error('[DB] Failed to store assistant message:', err);
    });

    // Breadcrumb: record the one-off detour in the active agent's own thread so
    // it stays coherent about work it delegated but did not run itself.
    if (breadcrumbAgentId && breadcrumbAgentId !== activeAgent) {
      await addMessage(
        chatId,
        threadId,
        messageId,
        'assistant',
        `[Delegated to agent "${activeAgent}"]\nRequest: ${text}\nResult: ${replyText}`,
        breadcrumbAgentId,
        undefined,
        turnId,
      ).catch(err => {
        console.error('[DB] Failed to store delegation breadcrumb:', err);
      });
    }

    // Async, out-of-band history gist indexing (#27) — never in the response path.
    schedulerService
      .sendHistoryGistJob({ turnId: response.turnId ?? turnId, scope })
      .catch(err => console.error('[History] Failed to enqueue gist job:', err));
    return response.compaction;
  } catch (error) {
    // Telegram is unreachable, so do not attempt another ctx.reply from this
    // catch block. That was causing a second failed send and then a misleading
    // "Error in middleware" entry for the same outage.
    if (isTelegramConnectionError(error)) {
      logTelegramDeliveryFailure(`Could not deliver response to chat ${chatId}`, error);
      return;
    }

    console.error('[Telegram Handler] Error:', error);
    const msg = error instanceof Error ? error.message : String(error);
    try {
      if (msg.startsWith('[Config]')) {
        await ctx.reply(`⚠️ Configuration error — check the dashboard to fix it.\n\n<code>${escapeHtml(msg)}</code>`, { parse_mode: 'HTML' });
      } else if (msg.startsWith('[LLM]')) {
        await ctx.reply(`⚠️ <b>All language models failed.</b>\n\n<pre>${escapeHtml(msg)}</pre>`, { parse_mode: 'HTML' });
      } else if (msg.startsWith('[Harness]')) {
        // An agent that runs in pi (#93) never falls back to the native loop: say why pi didn't run.
        await ctx.reply(`⚠️ <b>pi could not run this turn.</b>\n\n<pre>${escapeHtml(msg.replace(/^\[Harness\]\s*/, ''))}</pre>`, { parse_mode: 'HTML' });
      } else {
        await ctx.reply(FALLBACK_ERROR_MESSAGE);
      }
    } catch (deliveryError) {
      // Error reporting itself must never escape and become a bot middleware
      // failure. Keep this log sanitized for HttpError token-bearing causes.
      logTelegramDeliveryFailure(`Could not deliver error response to chat ${chatId}`, deliveryError);
    }
  } finally {
    clearInterval(typingInterval);
    // After the awaited reply write above: synthesis reads the transcript and
    // must find this turn's answer in it. Also runs on error exits, so a
    // finished job's result is never dropped.
    await dispatchTurnSpecialists({ chatId, agentId: activeAgent, turnJobIds, originalRequest: userContent });
    // Turn finished (delivered or errored out) — drop its recovery record so it
    // is not re-run on the next restart. Only a hard crash skips this.
    // The write is awaited first so a fast turn can't clear it before it lands.
    if (recorded) {
      await recorded;
      await clearPendingTurn(turnId).catch(err =>
        console.error('[DB] Failed to clear pending turn:', err),
      );
    }
  }
}
