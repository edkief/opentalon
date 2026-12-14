/**
 * Settles with `work`, or rejects with an AbortError as soon as `signal` aborts,
 * whichever comes first.
 *
 * The AI SDK passes its abort signal to tools but still waits for the ones that
 * are running, and most tools ignore it. A force `/cancel` during a long tool
 * call would therefore keep the turn alive until that tool finished, and since
 * user turns run one at a time per chat (#99), hold up every message behind it.
 *
 * The losing work is abandoned, not stopped: a tool that ignores the signal runs
 * to its own end, but the SDK makes no further model call on an aborted signal.
 */
export function raceAbort<T>(work: PromiseLike<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return Promise.resolve(work);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const err = new Error('Turn cancelled');
      err.name = 'AbortError';
      reject(err);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    // Always attached, so a late failure of abandoned work is never an
    // unhandled rejection.
    work.then(resolve, reject).then(() => signal.removeEventListener('abort', onAbort));
  });
}
