import { db } from './index';
import { pendingTurns, type NewPendingTurn, type PendingTurn } from './schema';
import { eq, sql } from 'drizzle-orm';

/**
 * Crash-recovery bookkeeping for in-flight agent turns.
 *
 * A row is written when a turn is queued (recordPendingTurn) and
 * deleted the moment the turn finishes — success or handled error — via a
 * `finally` in runTurn. A `finally` runs on normal completion and on caught
 * errors but NOT when the process is killed mid-turn, so any row that survives a
 * restart is exactly a turn that was running or waiting when the process died. Startup
 * recovery lists those rows and re-drives them. See src/lib/telegram/resume-turn.ts.
 */

/**
 * Turns recorded by this process, which is still going to run them. The bot
 * takes messages before startup recovery lists the table, so without this a
 * message arriving in between would be run once live and once as "recovered".
 */
const liveTurnIds = new Set<string>();

export async function recordPendingTurn(data: NewPendingTurn): Promise<void> {
  liveTurnIds.add(data.turnId);
  try {
    await db
      .insert(pendingTurns)
      .values(data)
      .onConflictDoUpdate({
        target: pendingTurns.turnId,
        set: { updatedAt: new Date() },
      });
  } catch (error) {
    // Non-fatal: failing to record a pending turn only forfeits crash recovery
    // for this one turn — it must never block the turn itself from running.
    console.error('[DB] Failed to record pending turn:', error);
  }
}

/** Remove a turn's recovery record once it has completed (reply delivered). */
export async function clearPendingTurn(turnId: string): Promise<void> {
  try {
    await db.delete(pendingTurns).where(eq(pendingTurns.turnId, turnId));
    // Only once the row is gone: a listing racing this delete must still skip it.
    liveTurnIds.delete(turnId);
  } catch (error) {
    console.error('[DB] Failed to clear pending turn:', error);
  }
}

/** Turns left in-flight by an earlier process — the recovery candidates on startup. */
export async function getInflightTurns(): Promise<PendingTurn[]> {
  try {
    const rows = await db.select().from(pendingTurns);
    return rows.filter((row) => !liveTurnIds.has(row.turnId));
  } catch (error) {
    console.error('[DB] Failed to load in-flight turns:', error);
    return [];
  }
}

/**
 * Atomically bump the recovery attempt counter and return the new value, so a
 * turn that reliably crashes the process on resume can be abandoned after a few
 * tries instead of crash-looping forever.
 */
export async function incrementTurnAttempts(turnId: string): Promise<number> {
  try {
    const [row] = await db
      .update(pendingTurns)
      .set({ attempts: sql`${pendingTurns.attempts} + 1`, updatedAt: new Date() })
      .where(eq(pendingTurns.turnId, turnId))
      .returning({ attempts: pendingTurns.attempts });
    return row?.attempts ?? 0;
  } catch (error) {
    console.error('[DB] Failed to increment turn attempts:', error);
    return 0;
  }
}
