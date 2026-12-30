import type { Speaker } from '../../domain/speaker.schema.js';
import { foldName } from '../../events/import-document.js';

/**
 * M12: "talk 2, speakers Ana Ferreira and Bea Two" -> talk 2, two names. Read in code, not by the model: the number
 * and the names are the note's own characters. Talks are given by number, never matched by title.
 */

export interface TalkAssignment {
  talk: number;
  names: string[];
  /** Words after the names that look like more names: said, not guessed at. */
  unread?: string;
}

const LEAD =
  /^(?:[\s,:=–—-]+|(?:(?:co-?)?speakers?|is|are|by|with|goes to|will be(?: given)?|given|from|for|to)(?![\p{L}\p{M}]))+/iu;
const WORD = String.raw`\p{Lu}[\p{L}\p{M}'’.-]*`;
const NAME = new RegExp(
  String.raw`^${WORD}(?:[ \t]+(?:(?:de|da|do|dos|das|van|von|der|den|del|la|le|el|bin|al)[ \t]+)*${WORD})*`,
  'u',
);
const AND = /^\s*(?:,\s*(?:(?:and|e)(?=\s)|&)?|(?:and|e|with)(?=\s)|&|\+)\s*/iu;
/** A month or a weekday, whole and alone: "talk 2 for February". "Maria" and "May Silva" are names. */
const A_DATE =
  /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|(?:mon|tues|wednes|thurs|fri|satur|sun)day)$/i;

export function talkAssignments(note: string): TalkAssignment[] {
  const heads = [...note.matchAll(/\btalk\s*#?\s*([1-9])\b(?!:\d)/gi)];
  return heads.flatMap((h, i) => {
    const from = h.index + h[0].length;
    const clause = note.slice(from, heads[i + 1]?.index);
    // A full stop ends it, but not the one of an initial ("Ana F. Silva").
    const end = clause.search(/[\n;!?]|(?<!(?:^|[\s.])\p{Lu})\.(?=\s|$)/u);
    let rest = (end < 0 ? clause : clause.slice(0, end)).replace(LEAD, '');
    const names: string[] = [];
    for (;;) {
      const name = NAME.exec(rest)?.[0].replace(/[.,-]+$/, '');
      if (!name || A_DATE.test(name)) break;
      names.push(name);
      rest = rest.slice(name.length);
      const and = AND.exec(rest)?.[0];
      if (!and) break;
      rest = rest.slice(and.length);
    }
    if (names.length === 0) return [];
    const unread = new RegExp(String.raw`${WORD}[ \t]+${WORD}`, 'u').test(rest) ? rest.trim() : '';
    return [{ talk: Number(h[1]), names, ...(unread ? { unread } : {}) }];
  });
}

/**
 * The stored speaker a name is: in full, or by the preferred name on their record when one speaker of this event has
 * it. A first name is never taken out of a full one.
 */
export function speakerCalled(
  name: string,
  speakers: readonly Speaker[],
  onEvent: ReadonlySet<string>,
): Speaker | undefined {
  const is = (n: string | undefined): boolean => n !== undefined && foldName(n) === foldName(name);
  const full = speakers.find((s) => is(s.name));
  if (full) return full;
  const preferred = speakers.filter((s) => onEvent.has(s._id) && is(s.preferredName));
  return preferred.length === 1 ? preferred[0] : undefined;
}

/**
 * Giving someone a talk and confirming them are two steps, and look alike on a phone. Said with every note that gives a
 * talk: who on it is still unconfirmed, and what waits for them. Nothing to say when they all are.
 */
export function stillUnconfirmed(talk: number, names: readonly string[]): string | undefined {
  const [first] = names;
  if (!first) return undefined;
  const n = String(talk);
  return (
    `Giving talk ${n} to someone does not confirm them. Not confirmed yet: ${names.join(', ')}. ` +
    `The slide for talk ${n} will not be built until ${names.length > 1 ? 'they all are' : 'they are'}. ` +
    `When someone says yes, send a note: "${first} confirmed".`
  );
}
