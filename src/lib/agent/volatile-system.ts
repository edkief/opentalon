/**
 * The state a turn has to keep in view: current time, active todos, and running
 * background specialists. It changes from one step to the next, so it must never
 * sit ahead of the conversation: any change there makes the model server
 * reprocess everything after it (#107).
 *
 * It is sent once at the start of the turn, ahead of the user's message, and
 * again as a note at the end whenever it changes. Nothing already sent is
 * rewritten. The model must still see every change: when it kept reading
 * `- [ ] task` while its own tool history said the task was done, a smaller model
 * re-issued the same `todo_update` forever (#55).
 *
 * Lives outside llm-executor.ts because tsx tests can't load the executor.
 */
import type { ModelMessage } from 'ai';
import { configManager } from '../config';
import { todoManager } from './todo-manager';
import { prependToUserContent } from './turn-parts';
import { getRunningJobsForChat } from '../db/jobs';
import type { NoteSource } from './turn-notes';

/**
 * Who the state is rendered for. A supervisor (the default) sees the chat's
 * todo list and the background jobs running for that chat. A specialist sees
 * only its own todo list (scoped by its id) and no job list: the chat's todos
 * and running jobs belong to the supervisor that spawned it, and showing them
 * made a specialist adopt the supervisor's plan and wait on its own job id.
 */
export interface VolatileScope {
  /** Set when rendering for a specialist run; its todo scope id. */
  specialistId?: string;
  /**
   * Set when rendering for a scheduled or heartbeat run (#105): that run's own
   * todos and jobs, not the conversation's. The two overlap in one chat, and a
   * user turn shown a scheduled task's list takes it for its own plan.
   */
  runScopeId?: string;
}

/** With the clock unchanged otherwise, a running turn is told the time this often. */
export const CLOCK_NOTE_MS = 10 * 60_000;

function localTime(at: Date): string {
  const timezone = configManager.get().timezone ?? 'UTC';
  const local = at.toLocaleString('en-AU', {
    timeZone: timezone,
    weekday: 'long',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
    hour12: false,
  });
  return `${local} (${timezone})`;
}

interface StateParts {
  todos: string;
  /** `undefined` when the lookup failed, which must not read as "none running". */
  jobs: string | undefined;
}

async function readState(chatId: string | undefined, scope: VolatileScope): Promise<StateParts> {
  const todoScope = scope.specialistId ?? scope.runScopeId ?? chatId;
  const list = todoScope ? todoManager.load(todoScope) : null;
  let todos = '';
  if (list && list.todos.length > 0) {
    // A fixed time, not an age: "1m ago" would change without the list changing.
    // It lets the model judge whether the list is still the current task.
    const updated = list.updatedAt ? `(last updated ${localTime(new Date(list.updatedAt))})\n` : '';
    todos = updated + todoManager.format(list);
  }

  let jobs: string | undefined = '';
  if (chatId && !scope.specialistId) {
    try {
      jobs = (await getRunningJobsForChat(chatId, scope.runScopeId))
        .map((j) => `- \`${j.id}\` (${j.status}): ${j.taskDescription?.split('\n')[0]?.slice(0, 80) ?? 'task'}`)
        .join('\n');
    } catch {
      // Non-fatal: job lookup failure must not break prompt generation.
      jobs = undefined;
    }
  }
  return { todos, jobs };
}

const JOBS_INTRO = 'These specialists are currently running for this conversation — do NOT re-spawn or duplicate their work:';

function renderState(state: StateParts, now: number): string {
  return [
    `## Current date & time\n${localTime(new Date(now))}`,
    ...(state.todos ? [`## Active Todos\n${state.todos}`] : []),
    ...(state.jobs ? [`## Background Specialists In Progress\n${JOBS_INTRO}\n${state.jobs}`] : []),
  ].join('\n\n');
}

/** The state as one block: time, todos, running specialists. Empty parts are left out. */
export async function buildVolatileSystem(chatId?: string, scope: VolatileScope = {}): Promise<string> {
  return renderState(await readState(chatId, scope), Date.now());
}

/**
 * A mid-turn note. Earlier notes stay in the prompt, with items this one shows as
 * done still unchecked, so it says it replaces them, and says "none" outright:
 * leaving a section out would let the previous one stand.
 */
function renderStateNote(state: StateParts, now: number, scope: VolatileScope): string {
  return [
    '[Current state: added automatically by the system, not written by the user]',
    'This replaces every earlier state note and todo list above. Carry on with the task; do not reply to this note.',
    `## Current date & time\n${localTime(new Date(now))}`,
    `## Active Todos\n${state.todos || '(none)'}`,
    ...(scope.specialistId
      ? []
      : [`## Background Specialists In Progress\n${state.jobs ? `${JOBS_INTRO}\n${state.jobs}` : '(none)'}`]),
  ].join('\n\n');
}

export interface TurnState {
  /** The state at the start of the turn. */
  block: string;
  /** Reports what has changed since `block`. One per generation, for {@link createTurnNotes}. */
  notes(): NoteSource;
}

/** Reads the state at the start of a turn, and tracks its changes from there. */
export async function openTurnState(
  chatId?: string,
  scope: VolatileScope = {},
  now: () => number = Date.now,
): Promise<TurnState> {
  const start = await readState(chatId, scope);
  const startedAt = now();

  return {
    block: renderState(start, startedAt),
    notes() {
      let shown = start;
      let shownAt = startedAt;
      return {
        async next() {
          const read = await readState(chatId, scope);
          // A failed job lookup is not a change: keep what was last shown.
          const state = { ...read, jobs: read.jobs ?? shown.jobs };
          const at = now();
          if (state.todos === shown.todos && state.jobs === shown.jobs && at - shownAt < CLOCK_NOTE_MS) return undefined;
          shown = state;
          shownAt = at;
          return renderStateNote(state, at, scope);
        },
        restart() {
          shown = start;
          shownAt = startedAt;
        },
      };
    },
  };
}

/** Puts the turn's starting state ahead of the last user message, as recalled notes are. */
export function withTurnState(messages: readonly ModelMessage[], block: string): ModelMessage[] {
  const text = `[Current state: added automatically by the system, not written by the user]\n\n${block}\n\n[End of current state]\n\n`;
  const out = [...messages];
  const i = out.findLastIndex((m) => m.role === 'user');
  if (i === -1) return [...out, { role: 'user', content: text.trimEnd() }];
  out[i] = prependToUserContent(out[i], text);
  return out;
}
