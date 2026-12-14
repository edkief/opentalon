import type { PendingTurn } from '../db/schema';

export interface RecoveryLimits {
  /** Turns recorded longer ago than this are swept, not resumed. */
  maxAgeMinutes: number;
  /** Most turns to resume in one boot, across all chats. */
  maxRecovered: number;
}

export interface RecoveryPlan {
  /** Turns to resume, oldest first, so each chat answers in the order it was asked. */
  resume: PendingTurn[];
  /** Records to clear without resuming, with the reason for the log. */
  sweep: { turn: PendingTurn; reason: string }[];
}

/**
 * Decide which turns that outlived the process are resumed at startup.
 *
 * The intent is to rescue turns interrupted by a *spurious restart*, not to
 * replay history, so two guards keep a stale or leaked pile-up from becoming a
 * replay storm:
 *   1. Recency window: a genuine interruption is seconds-to-minutes old. This
 *      also drains rows leaked by an earlier failed cleanup.
 *   2. Global cap: past it, only the newest turns are kept.
 *
 * A chat can have several: the turn that was running, and the messages waiting
 * behind it (#99). Each is a question nobody answered, so all are resumed, one
 * at a time on the chat's user lane.
 */
export function planRecovery(pending: PendingTurn[], limits: RecoveryLimits, now = Date.now()): RecoveryPlan {
  const createdMs = (t: PendingTurn): number => new Date(t.createdAt).getTime();
  const cutoff = now - limits.maxAgeMinutes * 60_000;
  const sweep: RecoveryPlan['sweep'] = [];

  const recent = pending
    .filter((turn) => {
      if (createdMs(turn) >= cutoff) return true;
      sweep.push({ turn, reason: `older than ${limits.maxAgeMinutes}m recency window` });
      return false;
    })
    .sort((a, b) => createdMs(a) - createdMs(b));

  const overflow = Math.max(0, recent.length - limits.maxRecovered);
  for (const turn of recent.slice(0, overflow)) {
    sweep.push({ turn, reason: `exceeds global recovery cap of ${limits.maxRecovered}` });
  }
  return { resume: recent.slice(overflow), sweep };
}
