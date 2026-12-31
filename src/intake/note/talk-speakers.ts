import type { Speaker } from '../../domain/speaker.schema.js';
import { foldName } from '../../events/import-document.js';

/**
 * M12: "talk 2, speakers Ana Ferreira and Bea Two" -> talk 2, two names. Read in code, not by the model: the number
 * and the names are the note's own characters. Talks are given by number, never matched by title.
 */

interface TalkAssignment {
  talk: number;
  names: string[];
  /** The ones no word says are people ("talk 2: Fast Indexes, Ana Two"): a title may look the same. */
  unsure: string[];
  /** Words before "by <name>", which are no name: a title nothing else read. */
  before?: string;
  /** Everything after the names, up to the end of the clause. */
  rest: string;
  /** "speakers", not "speaker": what follows a comma is another of them. */
  several: boolean;
}

const HEAD = /\btalk\s*#?\s*([1-9])\b(?!:\d)/gi;
const LEAD =
  /^(?:[\s,:=–—"“”«»'‘’…-]+|(?:(?:co-?)?speakers?|s|title|titled|entitled|called|is|are|by|with|goes to|will be(?: given)?|given|presented|from|for|to)(?![\p{L}\p{M}]))+/iu;
/** "<something>, by Ana Ferreira": what comes before "by" is the talk, not a person. */
const BY = new RegExp(
  String.raw`^(.+)(?<![\p{L}\p{M}])by\s+(?=\p{Lu}[\p{L}\p{M}'’.-]*[ \t]+\p{Lu})`,
  'iu',
);
/** A role and company read already ("…"), beside the name they belong to. */
const THEIRS = /^\s*(?:[,(–—-]|from|at)?\s*…\s*\)?/iu;
/** A line that ends in the middle of a phrase goes on in the next one. */
const WRAPPED = /((?<![\p{L}\p{M}])(?:by|and|e|with|speakers?|is)|[,:&])[ \t]*\n[ \t]*(?=\S)/giu;
const WORD = String.raw`\p{Lu}[\p{L}\p{M}'’.-]*`;
const NAME = new RegExp(
  String.raw`^${WORD}(?:[ \t]+(?:(?:de|da|do|dos|das|van|von|der|den|del|la|le|el|bin|al)[ \t]+)*${WORD})*`,
  'u',
);
/** What stands before a name and only a name. */
const SAYS_WHO = /(?<![\p{L}\p{M}])(?:(?:co-?)?speakers?|by|with|given|goes to)(?![\p{L}\p{M}])/iu;
const startsWith = (text: string, name: string): boolean =>
  text.startsWith(name) && !/^[\p{L}\p{M}\p{N}]/u.test(text.slice(name.length));
const AND = /^\s*(?:,\s*(?:(?:and|e)(?=\s)|&)?|(?:and|e|with)(?=\s)|&|\+)\s*/iu;
/** A month or a weekday, whole and alone: "talk 2 for February". "Maria" and "May Silva" are names. */
const A_DATE =
  /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|(?:mon|tues|wednes|thurs|fri|satur|sun)day)$/i;

/** Which talks a note numbers. */
export const talksNumbered = (note: string): Set<string> =>
  new Set([...note.matchAll(HEAD)].map((m) => m[1] ?? ''));

/**
 * A talk with no names is one whose words were not read as people. `known`: a name read already, which counts however it
 * is written ("by ana ferreira").
 */
export function talkAssignments(written: string, known?: string): TalkAssignment[] {
  const note = written.replace(WRAPPED, '$1 ');
  const heads = [...note.matchAll(HEAD)];
  return heads.flatMap((h, i) => {
    const from = h.index + h[0].length;
    const clause = note.slice(from, heads[i + 1]?.index);
    // A full stop ends it, but not the one of an initial ("Ana F. Silva").
    const end = clause.search(/[\n;!?]|(?<!(?:^|[\s.])\p{Lu})\.(?=\s|$)/u);
    const said = end < 0 ? clause : clause.slice(0, end);
    const lead = LEAD.exec(said)?.[0] ?? '';
    let rest = said.slice(lead.length);
    const before = /speaker/i.test(lead) ? undefined : BY.exec(rest);
    if (before) rest = rest.slice(before[0].length);
    const names: string[] = [];
    const unsure: string[] = [];
    const several = /speakers/i.test(lead);
    let sure = before !== null && before !== undefined ? true : SAYS_WHO.test(lead);
    for (;;) {
      const name =
        known !== undefined && startsWith(rest, known)
          ? known
          : NAME.exec(rest)?.[0].replace(/[.,-]+$/, '');
      if (!name || A_DATE.test(name)) break;
      names.push(name);
      if (!sure && !several) unsure.push(name);
      rest = rest.slice(name.length).replace(THEIRS, '');
      const and = AND.exec(rest)?.[0];
      if (!and) break;
      rest = rest.slice(and.length);
      // "and" joins a person to a person; a comma may bring anything.
      sure = /[\p{L}&+]/u.test(and);
    }
    return [
      {
        talk: Number(h[1]),
        names,
        rest: rest.trim(),
        several,
        unsure,
        ...(before?.[1] ? { before: before[1].replace(/[\s,"”]+$/, '') } : {}),
      },
    ];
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
