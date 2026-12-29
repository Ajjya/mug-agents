/**
 * THE thread inheritance, used by both linkers: speaker and organisation (src/inbox/linking.ts) and event
 * (src/inbox/event-linking.ts). Resolved per THREAD, over every message at once, never message by message in date
 * order: a message inherits what the other messages of its thread say, whether they are older or newer. So one pass
 * gives the final answer, and a second pass over its own output changes nothing.
 *
 * What a member "says" is the caller's business (a stored link, or its own evidence); what to do with several
 * different values is too (both linkers treat it as no link). This only answers: what do the OTHERS say?
 */
export interface ThreadVoice<V> {
  id: string;
  threadId: string;
  /** What this message says about its thread. Empty: it says nothing (it still hears the others). */
  says: readonly V[];
}

/** For every member: the distinct values the OTHER members of its thread say, in first-said order. */
export function fromOtherMembers<V>(
  voices: readonly ThreadVoice<V>[],
  key: (value: V) => string,
): Map<string, V[]> {
  // Per thread, per value: the value and every member that says it.
  const threads = new Map<string, Map<string, { value: V; by: Set<string> }>>();
  for (const v of voices) {
    const said = threads.get(v.threadId) ?? new Map<string, { value: V; by: Set<string> }>();
    for (const value of v.says) {
      const k = key(value);
      const entry = said.get(k) ?? { value, by: new Set<string>() };
      entry.by.add(v.id);
      said.set(k, entry);
    }
    threads.set(v.threadId, said);
  }
  const out = new Map<string, V[]>();
  for (const v of voices) {
    const said = threads.get(v.threadId);
    const others: V[] = [];
    for (const { value, by } of said?.values() ?? []) {
      if (by.size > 1 || !by.has(v.id)) others.push(value);
    }
    out.set(v.id, others);
  }
  return out;
}
