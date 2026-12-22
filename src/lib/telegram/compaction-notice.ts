import { getBot } from './send';
import type { AfterTurnOutcome, CompactionReporter } from '../agent/compactor';

export const COMPACTING_NOTICE =
  '🗜️ Compacting our conversation, which has grown long. Messages you send now are answered as soon as it is done.';

const thousands = (tokens: number) => `~${Math.round(tokens / 1000)}k`;

export function compactionResultText(outcome: AfterTurnOutcome): string {
  if (outcome.ok) {
    return (
      `🗜️ Conversation compacted: ${outcome.messages} older messages are now a summary ` +
      `(${thousands(outcome.before)} → ${thousands(outcome.after)} tokens). Recent messages are kept word for word.`
    );
  }
  return outcome.code === 'stopped'
    ? '🗜️ Compaction stopped.'
    : "⚠️ I couldn't compact our conversation. Nothing was lost, and I'll try again later.";
}

/** Shows an automatic compaction in the chat (#110): one silent message, updated with the result. */
export function telegramCompactionReporter(chatId: string): CompactionReporter {
  let messageId: number | undefined;
  return {
    async start() {
      const sent = await getBot()?.api.sendMessage(chatId, COMPACTING_NOTICE, { disable_notification: true });
      messageId = sent?.message_id;
    },
    async end(outcome) {
      const api = getBot()?.api;
      const text = compactionResultText(outcome);
      if (messageId !== undefined) await api?.editMessageText(chatId, messageId, text);
      else await api?.sendMessage(chatId, text, { disable_notification: true });
    },
  };
}
