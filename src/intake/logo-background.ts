import type { Background } from '../domain/organisation-logo.js';

/**
 * M12: the background a logo is for, as the organiser's caption or the file's name says it. Read in code. It is a claim,
 * not the answer: logo.ts holds it against what was measured.
 */
export interface BackgroundClaim {
  background: Background;
  from: 'caption' | 'filename';
  /** As written: "for dark background", "dark", "-on-dark". */
  words: string;
  /** Only "light" or "dark": brand packs use it for the ink too. Read as the background, and said so. */
  bare: boolean;
}

const LIGHT = String.raw`light|светл\p{L}*|світл\p{L}*`;
const DARK = String.raw`dark|т[её]мн\p{L}*`;
const EITHER = `${LIGHT}|${DARK}`;
const GROUND = String.raw`back\s?grounds?|bg|фон\p{L}*|тл[аі]`;
const PREPOSITION = String.raw`(?:for|on|для|на)\s+(?:(?:an?|the)\s+)?`;
const START = String.raw`(?<![\p{L}\p{N}-])`;
const END = String.raw`(?![\p{L}\p{N}-])`;
/** The end of what is said, or the word "logo": "for dark" there is a background, "for Dark Matter" a name. */
const STOP = String.raw`(?=\s*(?:[.,;:!?)\n]|$|logo))`;

const BOTH = new RegExp(
  `${START}(?:${PREPOSITION})?(?:${EITHER})\\s*(?:and|or|&|/|и|или|і|й|та|або)\\s*(?:${EITHER})(?:\\s+(?:${GROUND}))?${END}`,
  'iu',
);
const NAMED = new RegExp(
  `${START}(?:(?:${PREPOSITION})?(${EITHER})[\\s-]+(?:${GROUND})${END}|${PREPOSITION}(${EITHER})${END}${STOP})`,
  'giu',
);
const BARE = new RegExp(
  `${START}(${EITHER})(?:\\s+(?:version|variant|one|верси\\p{L}*|версі\\p{L}*|вариант|варіант))?${END}${STOP}`,
  'giu',
);
const isLight = new RegExp(`^(?:${LIGHT})$`, 'iu');
const which = (word: string): Background => (isLight.test(word) ? 'light' : 'dark');

/**
 * What a caption says about the background, and the caption without it, which is where the organisation's name is read.
 * A background named in full wins over a bare word; two different ones are no claim.
 */
export function backgroundInCaption(caption: string): { claim?: BackgroundClaim; rest: string } {
  const text = caption.normalize('NFC');
  if (BOTH.test(text)) return { rest: text.replace(BOTH, ' ') };
  const named = [...text.matchAll(NAMED)];
  const [first] = named;
  if (first) {
    const said = new Set(named.map((m) => which(m[1] ?? m[2] ?? '')));
    const [background] = said;
    const rest = text.replace(NAMED, ' ');
    return background && said.size === 1
      ? { claim: { background, from: 'caption', words: first[0], bare: false }, rest }
      : { rest };
  }
  // The last one: an earlier "light" is more likely a word of the name.
  const m = [...text.matchAll(BARE)].at(-1);
  if (!m) return { rest: text };
  return {
    claim: { background: which(m[1] ?? ''), from: 'caption', words: m[1] ?? '', bare: true },
    rest: `${text.slice(0, m.index)} ${text.slice(m.index + m[0].length)}`,
  };
}

/** What a file's name hints: `-on-dark`, else `-dark`, `-light`, `-white`, `-reverse`. White ink goes on dark. */
export function backgroundInFilename(name: string): BackgroundClaim | undefined {
  const stem = name.replace(/\.[a-z0-9]{1,5}$/i, '');
  const found = [
    ...stem.matchAll(/[-_. ](?:(on|for)[-_. ])?(dark|light|white|reversed?)(?=[-_. ]|$)/gi),
  ].map((m) => {
    const word = (m[2] ?? '').toLowerCase();
    const on = m[1] !== undefined;
    // "on-white" is a light background; "-white" alone is the ink.
    const background: Background = word === 'light' || (on && word === 'white') ? 'light' : 'dark';
    return { words: m[0], on, background };
  });
  const strongest = found.some((f) => f.on) ? found.filter((f) => f.on) : found;
  const [first] = strongest;
  if (!first || strongest.some((f) => f.background !== first.background)) return undefined;
  return { background: first.background, from: 'filename', words: first.words, bare: !first.on };
}
