import { LOGO_PURPOSES, PURPOSES, type LogoPurpose } from '../domain/organisation-logo.js';

/**
 * M12: what a logo is for, as the caption says it. Read in code. A purpose that is not in the table is never guessed at:
 * its words are given back, and the organiser is asked.
 */
export interface CaptionPurpose {
  purpose?: LogoPurpose;
  /** The words of a purpose that is not in the table: "closing slide", "stickers". */
  unknown?: string;
  /** The caption without it, which is where the organisation's name is read. */
  rest: string;
}

export const PREPOSITION = String.raw`(?:for|on|для|на)\s+(?:(?:an?|the|our|their)\s+)?`;
const START = String.raw`(?<![\p{L}\p{N}-])`;
const END = String.raw`(?![\p{L}\p{N}-])`;
const known = (p: LogoPurpose): RegExp =>
  new RegExp(`${START}(?:${PREPOSITION})?(?:${LOGO_PURPOSES[p].written})${END}`, 'giu');
/** Any other slide. */
const OTHER_SLIDE = new RegExp(
  String.raw`${START}${PREPOSITION}((?:[\p{L}\p{N}'’-]+\s+){0,3}(?:slides?|слайд\p{L}*))${END}`,
  'iu',
);
const NEGATED = new RegExp(`${START}(?:not|isn['’]t|не)${END}`, 'iu');

export function purposeInCaption(caption: string): CaptionPurpose {
  const text = caption.normalize('NFC');
  const said = PURPOSES.filter((p) => known(p).test(text));
  let rest = said.reduce((t, p) => t.replace(known(p), ' '), text);
  const other = OTHER_SLIDE.exec(rest);
  if (other) {
    rest = rest.replace(other[0], ' ');
    return { unknown: other[1] ?? '', rest };
  }
  const [purpose] = said;
  // Two of them, or "not for the main slide": asked, not chosen.
  return purpose && said.length === 1 && !NEGATED.test(text) ? { purpose, rest } : { rest };
}
