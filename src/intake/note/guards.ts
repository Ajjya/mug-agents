import { foldForName } from '../../domain/event-identity.js';

/**
 * Two guards from the 16 Dec incident ("Lisbon JUG is NOT co-hosting the February meetup, only python UG" was written
 * as a new co-host). Pure.
 *
 *  - A value whose clause says it is not so, no longer so, or replaces something is never written silently: it is
 *    asked, [Added] [No longer] [Neither].
 *  - A name not stored but close to a stored organisation is asked ("the same as Lisbon Python User Group?") before
 *    a new organisation is offered.
 */

/**
 * Words that make a clause say something is not so, or that it replaces something. Matched as whole words. M9 added
 * the words mail uses for it ("we are unable", "unfortunately", "postponed", "cannot"): shared with notes, since an
 * extra cue only means more is asked.
 */
const NEGATION_CUE =
  /\b(?:not|no longer|any ?more|dropped out|pulled out|fell through|withdr[ea]wn?|cancell?ed|called off|never|only|instead|\w+n['’]t|cannot|unable|unfortunately|regret(?:fully)?|postponed|rescheduled)\b/i;

/** Where a clause ends: punctuation, a line break, or "but". */
const CLAUSE_END = /[.;,!?\n]|\bbut\b/gi;

const collapse = (s: string): string => s.replace(/\s+/g, ' ');

/**
 * The negation cue in the clause around `span`, if any; every place the span occurs is checked.
 *
 * Inside the span too (17 Dec): a cue in the span is ignored ONLY when the field's own parser reads that word
 * (`parserReads`: food's parser reads "not", so "not providing food" is a value, false). Any other cue inside the span
 * holds the value, as one outside it does: a model's span from mail can be a whole phrase («… along with hot tea
 * only»), and a cue the parser does not read was, until this, looked at by nothing.
 */
export function negationCue(note: string, span: string, parserReads?: RegExp): string | undefined {
  const text = collapse(note);
  const s = collapse(span).trim();
  if (s === '') return undefined;
  const lower = text.toLowerCase();
  const needle = s.toLowerCase();
  const ends = [...text.matchAll(CLAUSE_END)].map((m) => ({
    at: m.index,
    to: m.index + m[0].length,
  }));
  for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + 1)) {
    const from = ends.filter((e) => e.to <= at).at(-1)?.to ?? 0;
    const to = ends.find((e) => e.at >= at + s.length)?.at ?? text.length;
    const outside = `${text.slice(from, at)} ${text.slice(at + s.length, to)}`;
    const cue = NEGATION_CUE.exec(outside)?.[0];
    if (cue) return cue;
  }
  const cues = new RegExp(NEGATION_CUE.source, 'gi');
  for (const m of s.matchAll(cues)) if (!parserReads?.test(m[0])) return m[0];
  return undefined;
}

/**
 * M8: the closed list of words that say something is no longer so. A retraction the model reports is taken only when
 * its `words` hold one of these: the model says WHAT is retracted, code decides whether the note says it.
 */
const RETRACTION_CUE =
  /\b(?:not|no longer|any ?more|dropped out|pulled out|withdr[ea]wn?|cancell?ed|fell through|is off|won['’]t|can['’]?t make it|cannot make it|isn['’]t|aren['’]t|out of)\b/i;

/** The cue in a retraction's words, or undefined: then it is not taken. */
export function retractionCue(words: string): string | undefined {
  return RETRACTION_CUE.exec(collapse(words))?.[0];
}

/** The clause around the first place `span` occurs in the note (what a held value's "No longer" quotes). */
export function clauseAround(note: string, span: string): string {
  const text = collapse(note);
  const s = collapse(span).trim();
  const at = text.toLowerCase().indexOf(s.toLowerCase());
  if (at < 0) return s;
  const ends = [...text.matchAll(CLAUSE_END)].map((m) => ({
    at: m.index,
    to: m.index + m[0].length,
  }));
  const from = ends.filter((e) => e.to <= at).at(-1)?.to ?? 0;
  const to = ends.find((e) => e.at >= at + s.length)?.at ?? text.length;
  return text.slice(from, to).trim();
}

/** Short forms organisers write for the kinds of group this project meets. */
const EXPAND: Record<string, string[]> = {
  ug: ['user', 'group'],
  jug: ['java', 'user', 'group'],
  mug: ['mongodb', 'user', 'group'],
  pug: ['python', 'user', 'group'],
  gdg: ['google', 'developer', 'group'],
};
/** Words that say what kind of group it is, never which one. */
const GENERIC = new Set([
  'user',
  'group',
  'meetup',
  'community',
  'the',
  'of',
  'de',
  'da',
  'do',
  'and',
]);

function tokens(name: string): Set<string> {
  const words = foldForName(name)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w !== '');
  return new Set(words.flatMap((w) => EXPAND[w] ?? [w]));
}

export function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0] ?? 0;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j] ?? 0;
      row[j] = Math.min(cur + 1, (row[j - 1] ?? 0) + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length] ?? 0;
}

/**
 * Whether two names may be one organisation: every word of one is in the other (short forms expanded, and at least
 * one word that names WHICH group, not only what kind), or they differ by a typo or two.
 */
export function namesClose(a: string, b: string): boolean {
  const fa = foldForName(a);
  const fb = foldForName(b);
  if (fa === '' || fb === '') return false;
  if (fa === fb) return true;
  if (Math.min(fa.length, fb.length) >= 5 && distance(fa, fb) <= 2) return true;
  const ta = tokens(a);
  const tb = tokens(b);
  const [small, big] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  const specific = [...small].filter((w) => !GENERIC.has(w));
  return specific.length > 0 && [...small].every((w) => big.has(w));
}

/** The stored organisations whose name or an alias is close to `written`, at most three, closest named first. */
export function nearOrganisations<
  T extends { _id: string; name: string; aliases?: readonly string[] | undefined },
>(organisations: readonly T[], written: string): T[] {
  return organisations
    .filter((o) => [o.name, ...(o.aliases ?? [])].some((n) => namesClose(written, n)))
    .slice(0, 3);
}

/**
 * The stored organisations a written name may mean, closest first, at most three: for a question that is asked before
 * anything else is offered, so wider than `nearOrganisations`. Empty when nothing names the same thing at all.
 */
export function closestOrganisations<
  T extends { _id: string; name: string; aliases?: readonly string[] | undefined },
>(organisations: readonly T[], written: string): T[] {
  const w = tokens(written);
  const folded = foldForName(written);
  const score = (name: string): number => {
    const n = tokens(name);
    const both = [...w].filter((t) => n.has(t));
    const words = both.some((t) => !GENERIC.has(t)) ? (2 * both.length) / (w.size + n.size) : 0;
    const f = foldForName(name);
    const letters = 1 - distance(folded, f) / Math.max(folded.length, f.length, 1);
    return Math.max(words, letters >= 0.6 ? letters : 0);
  };
  return organisations
    .map((o) => ({ o, s: Math.max(...[o.name, ...(o.aliases ?? [])].map(score)) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, 3)
    .map((x) => x.o);
}
