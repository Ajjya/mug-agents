/**
 * What a note says that nothing read. Pure.
 *
 * The rule (31 Dec 2026): two or more unread words in a row are content, and are said back; anything shorter is not. It
 * looks at the whole note, and never at capitals: notes are written in a hurry, in small letters. A run ends where
 * something was read, and at the end of a sentence. Its first and last words do not count when they are only grammar, or
 * only introduce a value ("Event will start" before a time that was read) or close a note ("all agreed", "thanks").
 */

const NOT_CONTENT = new Set(
  (
    'the a an is are was be been will would has have had and or e but for from on in at by with to of as it its he she ' +
    'they we i you me us his her their our my your this that there here now also instead about up all not no so if then ' +
    'than until till one next ' +
    // What introduces a value.
    'event meetup evening venue room space talk title speaker speakers speaking speak speaks give gives giving start ' +
    'starts starting begins end ends meet doors contact photo ' +
    // What closes a note.
    'agreed confirmed ok okay thanks thank see'
  ).split(' '),
);
const counts = (word: string): boolean => !NOT_CONTENT.has(word.toLowerCase());

const WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}'’-]*/gu;
const TALK_NUMBER = /\btalk\s*#?\s*[1-9]\b/gi;
/** A line break alone is only wrapping. */
const SENTENCE_END = /[;!?]|\.(?=\s|$)|\n\s*\n/g;
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The runs of unread words, as written. `read`: what was read, or refused with a reason, as spans of the note. */
export function unreadRuns(note: string, read: readonly string[]): string[] {
  let left = note;
  const blank = (re: RegExp): void => {
    // Marked on the note as written, so that spans that overlap all count.
    for (const m of note.matchAll(re))
      left = left.slice(0, m.index) + '\0'.repeat(m[0].length) + left.slice(m.index + m[0].length);
  };
  blank(TALK_NUMBER);
  blank(SENTENCE_END);
  for (const span of read) {
    const words = span
      .trim()
      .split(/\s+/)
      .map(escape)
      .join(String.raw`\s+`);
    if (words !== '')
      blank(new RegExp(String.raw`(?<![\p{L}\p{N}])${words}(?![\p{L}\p{N}])`, 'giu'));
  }
  return left.split(/\0+/).flatMap((run) => {
    const words = [...run.matchAll(WORD)];
    const first = words.findIndex((w) => counts(w[0]));
    const last = words.findLastIndex((w) => counts(w[0]));
    const [from, to] = [words[first], words[last]];
    if (!from || !to || last === first) return [];
    return [run.slice(from.index, to.index + to[0].length).replace(/\s+/g, ' ')];
  });
}
