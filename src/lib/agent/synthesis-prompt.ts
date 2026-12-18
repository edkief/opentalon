/**
 * The prompt of a synthesis turn: the supervisor turn that receives the results
 * of background specialists after the turn that spawned them has ended.
 *
 * By the time it runs, the spawning turn has replied and that reply is in the
 * transcript (#101). The reply often already covers the result: the supervisor
 * kept working, or the result arrived mid-turn for another job of the batch.
 * So the prompt asks for only what is new, allows `NO_REPLY`, and keeps the
 * turn to relaying and reviewing, within a small step budget.
 *
 * Pure, so tsx tests can load it.
 */
import type { DeliverableJob } from './turn-deliveries';
import { NO_REPLY } from './no-reply';

export interface SynthesisPromptInput {
  /** The user message of the turn that spawned the jobs. */
  originalRequest: string | null | undefined;
  /** The batch's jobs, all terminal. */
  members: readonly DeliverableJob[];
  /** Todo-list guidance, already rendered; empty when the chat has none pending. */
  todoSection?: string;
  /** The turn's step budget, stated so the model plans within it. */
  maxSteps: number;
}

export function buildSynthesisPrompt({ originalRequest, members, todoSection = '', maxSteps }: SynthesisPromptInput): string {
  const single = members.length === 1;
  // One specialist: pass the full stored result (already capped at 5000 in the
  // jobs row) to preserve detail. Many: bound each result to keep the prompt small.
  const perResultBudget = single ? Infinity : 3000;
  const sections = [...members]
    .sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0))
    .map((j) => {
      const label = j.taskDescription.split('\n')[0]?.slice(0, 80) ?? 'Task';
      const result = j.result ?? j.errorMessage ?? '(no output)';
      const truncated = result.length > perResultBudget ? result.slice(0, perResultBudget) + '...' : result;
      const statusNote = j.status !== 'completed' ? ` [${j.status}]` : '';
      return `[${label}]${statusNote} (job: \`${j.id}\`)\n${truncated}`;
    })
    .join('\n\n');

  return (
    `The user asked: "${originalRequest ?? '(original request unavailable)'}"\n\n` +
    `You delegated this work to ${single ? 'a background specialist' : `${members.length} background specialists`}, then replied. ` +
    `${single ? 'It has' : 'They have'} now completed:\n\n${sections}\n\n` +
    `Your reply to that request is the latest assistant message in the conversation above. Read it first.\n` +
    `- If it already gives the user what ${single ? 'this result says' : 'these results say'}, reply with exactly ${NO_REPLY} and nothing else. ` +
    `Nothing is posted, and the user is not sent the same answer twice.\n` +
    `- Otherwise reply with only what is new or corrected compared to that reply. ` +
    `Preserve important detail rather than over-summarizing, but do not repeat what the user already has.\n\n` +
    `This turn relays and reviews: take follow-up actions that use the ${single ? 'result' : 'results'} ` +
    `(saving findings to memory, publishing or formatting output, asking a clarifying question), ` +
    `but do not redo the investigation yourself. If more work is needed, spawn a background specialist for it. ` +
    `You have at most ${maxSteps} steps. ` +
    `Do not mention the delegation mechanics or job IDs in your reply.` +
    todoSection
  );
}
