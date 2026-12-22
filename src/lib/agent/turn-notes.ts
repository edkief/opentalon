/**
 * Append-only notes inside a running turn (#107).
 *
 * Model servers cache a prompt by its prefix, so within a turn every step should
 * send the previous step's messages unchanged, plus new ones. Whatever the
 * framework has to tell the model mid-turn (finished specialists, changed todos)
 * is therefore added at the end as a user message, and stays where it was added.
 *
 * User messages, because the Anthropic and Google adapters reject a system
 * message after the conversation has started.
 *
 * An override from `prepareStep` lasts one step: the AI SDK builds every step's
 * list from the initial messages plus the responses so far (#101). So each note
 * remembers where it went, as an index into that SDK list (its length when the
 * note arrived, always just after the previous step's tool results), and every
 * call splices all of them back in at their places.
 */
import type { ModelMessage } from 'ai';

export interface NoteSource {
  /** Text to add now, or `undefined` when there is nothing new. Called once per step. */
  next(): Promise<string | undefined>;
  /**
   * Called when the turn starts over from its initial messages on a fallback
   * model. A source that has it can say everything again, so its notes are
   * dropped. Notes of a source without it are said only once: they are kept.
   */
  restart?(): void;
}

export interface TurnNotes {
  /**
   * The `prepareStep` message rewriter. Returns the list with every note so far
   * spliced in, or `undefined` when there is none.
   */
  apply(messages: ModelMessage[]): Promise<ModelMessage[] | undefined>;
}

/** One per generation (main turn, finalise turn). Sources add their notes in the given order. */
export function createTurnNotes(sources: readonly NoteSource[]): TurnNotes {
  let notes: Array<{ at: number; source: NoteSource; message: ModelMessage }> = [];
  let lastLength = 0;

  return {
    async apply(messages) {
      const end = messages.length;
      // Every step adds messages, so a shorter list is a new attempt. The old
      // indexes mean nothing there, and could split a tool call from its result.
      if (end < lastLength) {
        for (const source of sources) source.restart?.();
        notes = notes.filter((n) => !n.source.restart).map((n) => ({ ...n, at: end }));
      }
      lastLength = end;

      for (const source of sources) {
        const text = await source.next();
        if (text) notes.push({ at: end, source, message: { role: 'user', content: text } });
      }
      if (notes.length === 0) return undefined;

      const out: ModelMessage[] = [];
      let from = 0;
      for (const { at, message } of notes) {
        out.push(...messages.slice(from, at), message);
        from = at;
      }
      out.push(...messages.slice(from));
      return out;
    },
  };
}
