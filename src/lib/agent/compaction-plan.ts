/**
 * When a conversation is compacted, and how much of it (#110).
 *
 * A conversation's history is only ever added to, so each turn's prompt starts
 * with the previous turn's and the model server can reuse its cache. Once the
 * prompt the *next* turn would start from reaches the trigger, the older turns
 * are replaced by one summary, and it only grows again from there.
 *
 * Pure, and outside llm-executor.ts because tsx tests can't load the executor.
 */
import type { ModelMessage, ToolSet } from 'ai';
import { estimateTokens } from './context-attribution';
import type { ResolvedModel } from './model-resolver';
import { buildTurnParts, toModelMessages } from './turn-parts';

export const DEFAULT_TRIGGER_TOKENS = 150_000;
export const DEFAULT_KEEP_RECENT_TOKENS = 12_000;
/** This many messages also trigger a compaction, however short they are. */
export const TRIGGER_ROWS = 1_000;
/**
 * Most history rows loaded into a prompt. Above TRIGGER_ROWS, so it only cuts
 * anything while compaction is off or keeps failing.
 */
export const HISTORY_ROW_CAP = 1_200;

export interface CompactionConfig {
  enabled?: boolean;
  triggerTokens?: number;
  keepRecentTokens?: number;
  modelTriggerTokens?: Record<string, number>;
}

/** The lowest limit among the models that may answer the next turn, fallbacks included. */
export function triggerTokensFor(cfg: CompactionConfig | undefined, modelStrings: readonly string[]): number {
  const perModel = modelStrings.flatMap((m) => cfg?.modelTriggerTokens?.[m] ?? []);
  return Math.min(cfg?.triggerTokens ?? DEFAULT_TRIGGER_TOKENS, ...perModel);
}

/** What a finished turn leaves for the compaction that may follow it. */
export interface CompactionBasis {
  /** The model that answered: its server holds this conversation's prompt in cache. */
  model: ResolvedModel;
  /** The start of the prompt exactly as the turn sent it. */
  system: ModelMessage;
  tools?: ToolSet;
  activeTools?: string[];
  /** Size of the prompt the next turn starts from, without its new message. */
  nextPromptTokens: number;
  /** History rows the next turn loads. */
  rows: number;
  triggerTokens: number;
  keepRecentTokens: number;
}

const estimateMessages = (messages: readonly ModelMessage[]): number =>
  messages.reduce((sum, m) => sum + estimateTokens(typeof m.content === 'string' ? m.content : JSON.stringify(m.content)), 0);

/** Roughly what a stored row adds to every later prompt. */
export const estimateRowTokens = (row: { role: string; content: string; parts?: unknown[] | null }): number =>
  estimateMessages(toModelMessages({ role: row.role as 'user', content: row.content, parts: row.parts ?? [] }));

/**
 * The size of the prompt the next turn starts from: what this turn started from,
 * plus what it adds to the history. Not this turn's last step, which also holds
 * its full tool output; most of that is cut before it is replayed (#85).
 */
export function nextPromptTokens(turn: {
  /** Reported by the provider for the first step. Absent on servers that report no usage. */
  firstStepTokens?: number;
  /** The first step's messages, to estimate from when that is missing. */
  messages: readonly ModelMessage[];
  /** Crash recovery: part of the first step, but not of later turns as such. */
  resumeMessages?: readonly ModelMessage[];
  reply: string;
  responseMessages?: ModelMessage[];
}): number {
  const start = turn.firstStepTokens || estimateMessages(turn.messages);
  const added = estimateRowTokens({ role: 'assistant', content: turn.reply, parts: buildTurnParts(turn.responseMessages) });
  return Math.max(0, start - estimateMessages(turn.resumeMessages ?? [])) + added;
}

/**
 * How many of the oldest rows to summarise. What is kept starts with a user
 * message, never splits a turn, and fits `keepRecentTokens`, except that the
 * newest turn is always kept. 0 when there is nothing older; every row when
 * `keepRecentTokens` is 0.
 */
export function planHistoryCut(
  rows: readonly { role: string; turnId?: string | null; tokens: number }[],
  keepRecentTokens: number,
): number {
  if (keepRecentTokens <= 0) return rows.length;
  const firstRowOf = new Map<string, number>();
  rows.forEach((r, i) => {
    if (r.turnId && !firstRowOf.has(r.turnId)) firstRowOf.set(r.turnId, i);
  });

  let cut = 0;
  let kept = 0;
  // Where the earliest turn seen so far starts: turns of scheduled runs overlap others.
  let reach = rows.length;
  for (let i = rows.length - 1; i > 0; i--) {
    const { role, turnId, tokens } = rows[i];
    kept += tokens;
    reach = Math.min(reach, turnId ? firstRowOf.get(turnId)! : i);
    if (role !== 'user' || reach < i) continue;
    if (cut > 0 && kept > keepRecentTokens) break;
    cut = i;
  }
  return cut;
}
