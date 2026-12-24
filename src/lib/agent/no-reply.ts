/**
 * The reply an automated turn gives when it has nothing to tell the chat (#101).
 *
 * A synthesis turn replies with it when the spawning turn's answer already
 * covered the specialist's result: nothing is posted, and the run is still
 * stored in history. A scheduled run replies with it when its task asks for
 * quiet and that case applies (#95, `telegram/scheduled-prompt.ts`). Heartbeats keep their own `HEARTBEAT_OK`.
 */
export const NO_REPLY = 'NO_REPLY';

/**
 * True when the whole reply is the sentinel. Tolerates the wrapping models tend
 * to add (whitespace, backticks, bold, a trailing period), and nothing else: a
 * reply that says more than the sentinel is a real reply.
 */
export function isNoReply(text: string | undefined | null): boolean {
  if (!text) return false;
  const bare = text.trim().replace(/^[`*_\s]+|[`*_\s.]+$/g, '');
  return bare === NO_REPLY;
}
