/**
 * Process-wide slots for background specialists (#103).
 *
 * Background specialists used to run on their chat's `default` lane in the turn
 * queue. That serialised one chat's specialists behind each other (three
 * "parallel" specialists ran in sequence), deadlocked an embed turn waiting on
 * its own specialist (embed turns share that lane), and did nothing to bound
 * load across chats: `llm.maxConcurrentSpecialists` went to pg-boss, whose
 * handler returns as soon as the job is handed off.
 *
 * Specialists are stateless and never write the transcript, so they don't need
 * the chat's lane. They take a slot here instead. With no cap configured they
 * start at once; with `llm.maxConcurrentSpecialists` set, at most that many run
 * at a time across the whole process, the rest waiting oldest first. A
 * self-hosted model that can only serve one or two agents sets it to 1 or 2.
 *
 * The cap is read whenever a slot is taken or released, so a config edit
 * applies to the next job without a restart.
 */

import { configManager } from '../config';

export interface Slots {
  /** Runs `task` once a slot is free. Resolves or rejects with the task. */
  run<T>(task: () => Promise<T>): Promise<T>;
  /** Tasks running and waiting right now. */
  stats(): { running: number; waiting: number };
}

/**
 * `getCap` returns the cap, or undefined (or a non-positive number) for none.
 * `recheckMs`: while tasks wait, how often the cap is re-read, so raising it
 * starts them without waiting for a running task to finish.
 */
export function createSlots(getCap: () => number | undefined, recheckMs = 1000): Slots {
  let running = 0;
  const waiting: Array<() => void> = [];
  let recheck: ReturnType<typeof setInterval> | undefined;

  const hasRoom = (): boolean => {
    const cap = getCap();
    return cap === undefined || !(cap > 0) || running < cap;
  };

  const drain = (): void => {
    while (waiting.length > 0 && hasRoom()) {
      running += 1;
      waiting.shift()!();
    }
    if (waiting.length === 0 && recheck) {
      clearInterval(recheck);
      recheck = undefined;
    }
  };

  return {
    async run<T>(task: () => Promise<T>): Promise<T> {
      if (waiting.length === 0 && hasRoom()) {
        running += 1;
      } else {
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          if (!recheck) {
            recheck = setInterval(drain, recheckMs);
            recheck.unref?.();
          }
        });
        // drain() counted this task as running before waking it.
      }
      try {
        return await task();
      } finally {
        running -= 1;
        drain();
      }
    },
    stats: () => ({ running, waiting: waiting.length }),
  };
}

const GLOBAL_KEY = Symbol.for('opentalon.specialistSlots');

/**
 * The process's specialist slots. Kept on globalThis, like the turn queue, so a
 * dev hot reload doesn't create a second set that ignores the first one's load.
 */
export function specialistSlots(): Slots {
  const g = globalThis as unknown as Record<symbol, Slots | undefined>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = createSlots(() => configManager.get().llm?.maxConcurrentSpecialists);
  }
  return g[GLOBAL_KEY]!;
}
