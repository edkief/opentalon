/**
 * The user message of a scheduled run, and the rule that lets it stay silent (#95).
 *
 * A run reports back unless its task asks for quiet ("only message me if the
 * check fails") and that case applies: then it replies `NO_REPLY` and nothing is
 * posted. The task decides, not the agent, so a plain reminder always arrives.
 *
 * Pure, so tsx tests can load it.
 */
import { NO_REPLY } from '../agent/no-reply';

export const QUIET_REPLY_RULE =
  `If the task itself says not to message the user in some case (for example "only tell me if something is wrong"), ` +
  `and that case applies, reply with exactly ${NO_REPLY} and nothing else: nothing is posted. ` +
  `Otherwise always report back, even if there is little to say. ` +
  `Never reply ${NO_REPLY} when part of the task failed, could not be checked, or needs the user's attention.`;

export function buildScheduledTaskMessage(task: string): string {
  return (
    `[Scheduled Task Triggered]\n\n` +
    `Task: ${task}\n\n` +
    `Please carry out this task now and report back to the user.\n\n` +
    QUIET_REPLY_RULE
  );
}
