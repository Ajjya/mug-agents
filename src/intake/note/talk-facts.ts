import { foldName } from '../../events/import-document.js';

/**
 * A talk's title and its speaker's role and company, from a note. The model points at the words; code decides what
 * they are, and whether they are clear enough to propose or have to be asked about. Pure.
 */

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every place a span stands in the note, whatever the line wrapping. */
function places(note: string, span: string): { at: number; to: number }[] {
  const words = collapse(span).split(' ').map(escape);
  if (words[0] === '') return [];
  return [...note.matchAll(new RegExp(words.join(String.raw`\s+`), 'g'))].map((m) => ({
    at: m.index,
    to: m.index + m[0].length,
  }));
}

/** Stands where words already read were, so that nothing else is read from them. */
const READ = '…';
export const without = (note: string, span: string): string =>
  places(note, span).reduceRight((s, p) => s.slice(0, p.at) + READ + s.slice(p.to), note);

const QUOTES = /^["“”«»„'‘’]+|["“”«»„'‘’]+$/g;
const OPENS = /["“«„'‘]\s*$/;
const CLOSES = /^\s*["”»“'’]/;
/** What stands before a title, and only a title: "talk 1 is", "the title of her talk is", "called". */
const NAMES_A_TITLE =
  /(?:\btalk\s*#?\s*[1-9](?:['’]s)?[\s:=,–—-]*(?:(?:is|title|called|titled|entitled|will be)[\s:=,–—-]*)*|\btitle\b[^.;\n]{0,60}?(?:\bis|[:=])\s*|\b(?:called|titled|entitled)[\s:]*)$/i;
/** Where an unquoted title may stop. Anything else after it, and the model may have cut it short. */
const TITLE_ENDS = /^\s*(?:$|[,;:!?()\n]|\.(?=\s|$)|[–—-]\s|(?:presented |given )?by\s)/i;

const OF_PROSE = /\b(?:abstract|bio|description)\b[^.;!?\n]*$/i;

export interface TitleRead {
  value: string;
  /** False: it may be only what the talk is about, so it is asked. */
  clear: boolean;
}

export function readTitle(note: string, span: string, speaker?: string): TitleRead | undefined {
  const value = collapse(span)
    .replace(/[,;:]$|(?<!\.)\.$/, '')
    .replace(QUOTES, '')
    .trim();
  if (value === '' || (speaker && foldName(value) === foldName(speaker))) return undefined;
  // "talk 1" is its number. "Her abstract is about ..." describes an abstract, which a note does not give.
  if (/^(?:the\s+)?talk\s*#?\s*\d*$/i.test(value)) return undefined;
  if (places(note, span).every(({ at }) => OF_PROSE.test(note.slice(0, at)))) return undefined;
  const holdsName = speaker !== undefined && foldName(value).includes(foldName(speaker));
  const clear = places(note, span).some(({ at, to }) => {
    const before = note.slice(0, at);
    const after = note.slice(to);
    const quoted =
      (OPENS.test(before) && CLOSES.test(after)) || /^["“«„].*["”»“]$/s.test(collapse(span));
    return quoted || (NAMES_A_TITLE.test(before) && TITLE_ENDS.test(after));
  });
  return { value, clear: clear && !holdsName };
}

const ROLE =
  /\b(?:engineer|developer|programmer|architect|manager|lead|leader|head|director|(?:co-?)?founder|c[teidp]o|vp|president|owner|partner|scientist|analyst|consultant|advocate|evangelist|devrel|designer|researcher|professor|lecturer|teacher|student|administrator|admin|dba|sre|specialist|officer|freelancer|contractor|intern|engenheir[oa]|programador[a]?|arquitet[oa]|gestor[a]?|professor[a]?|consultor[a]?|estudante)\b/i;
export const isRole = (s: string): boolean => ROLE.test(s);
/** Beside a name, these say the next word is where they work. */
const WORKS_AT = /(?:\b(?:from|at|of|works? (?:for|with))\s+|@\s*|\(\s*)$/i;

export interface AffiliationRead {
  /** As the record keeps it, "Role at Company", which the deck splits; one alone as it is. Two: which is asked. */
  values: string[];
  /** False: a name after a comma may be a second speaker, so it is asked. */
  clear: boolean;
}

export function readAffiliation(
  note: string,
  span: string,
): AffiliationRead | { why: string } | undefined {
  const text = collapse(span)
    .replace(/^\(|\)$/g, '')
    .replace(/^(?:from|at)\s+/i, '')
    .replace(/[.,;]$/, '')
    .trim();
  if (text === '') return undefined;
  const at = /^(.+?),?\s+(?:at|@)\s+(.+)$/i.exec(text);
  if (at) return { values: [`${at[1] ?? ''} at ${at[2] ?? ''}`], clear: true };
  const from = /^(.+?),?\s+from\s+(.+)$/i.exec(text);
  if (from && isRole(from[1] ?? ''))
    return { values: [`${from[1] ?? ''} at ${from[2] ?? ''}`], clear: true };
  const [a = '', b, ...more] = text.split(/\s*[,/|]\s*|\s+[–—-]\s+/);
  if (more.length > 0) return { why: 'write it as "role at company"' };
  if (b !== undefined && b !== '') {
    if (isRole(a) && !isRole(b)) return { values: [`${a} at ${b}`], clear: true };
    if (isRole(b) && !isRole(a)) return { values: [`${b} at ${a}`], clear: true };
    return { values: [`${a} at ${b}`, `${b} at ${a}`], clear: true };
  }
  const clear = isRole(text) || places(note, span).some((p) => WORKS_AT.test(note.slice(0, p.at)));
  return { values: [text], clear };
}

const FILLER =
  /(?<![\p{L}\p{M}])(?:the|an?|is|are|will|be|and|e|or|for|from|on|in|at|by|with|to|of|talk|speakers?|confirmed|agreed|all|he|she|they|this|next|jan\w*|feb\w*|mar(?:ch)?|apr\w*|may|june?|july?|aug\w*|sep\w*|oct\w*|nov\w*|dec\w*|(?:mon|tue|wed|thu|fri|sat|sun)\w*)(?![\p{L}\p{M}])/giu;

/**
 * Whether words after "talk N" were left unread: a capitalised word beside speakers that were read, or two words of any
 * kind where nobody was. What another field was read from (`spans`) is not left.
 */
export function leftUnread(text: string, spans: readonly string[], nobody: boolean): boolean {
  const rest = spans.reduce(without, text).replaceAll(READ, ' ').replace(FILLER, ' ');
  const words = rest.match(/\p{L}[\p{L}\p{M}'’-]{2,}/gu) ?? [];
  return words.some((w) => /^\p{Lu}/u.test(w)) || (nobody && words.length > 1);
}
