import type { LogoFile, Organisation } from './organisation.schema.js';

/**
 * M12: an organisation has one logo per PURPOSE: what it is for, in the organiser's words. A slide takes the logo for its
 * own purpose. There is no fallback: another purpose's logo is never used in its place, and none is made from another.
 *
 * A purpose is one place on one tone, so the file for a purpose is the one drawn for that tone. The talk slides alternate,
 * so the co-host's place on them is two purposes: which one a slide takes is decided by the tone of the half the logo lands
 * on. The rule, and the table of tones, are SETS in tools/deck/deck.py.
 *
 * This is the one table. A new purpose is a new row; its name is what the bot lists and asks with.
 */
export const LOGO_PURPOSES = {
  /** The co-host's place on the joint opening slide ("opening" in the deck's code and reports). */
  mainSlide: {
    name: 'the main slide',
    /** How a caption writes it (a regular expression, case ignored). Only what can mean nothing else. */
    written: String.raw`(?:main|opening)[\s-]+slide|(?:главн|головн)\p{L}*\s+слайд\p{L}*`,
    /** Its place in the kit, in inches. */
    place: { width: 4.61, height: 1.18 },
    /** The caption to send it with. */
    caption: (organisation: string): string => `${organisation} logo for the main slide`,
    used: 'every event they co-host uses it',
  },
  /** The HOSTED AT card, on the dark side of both openings. */
  venue: {
    name: 'the venue card',
    written: String.raw`(?:the\s+)?venue(?:['’]s)?(?:\s+card)?|hosted\s+at|(?:площадк|майданчик)\p{L}*`,
    /** What a logo may take of the card, which is 4.82 x 3.62 (CARD_SHARE in tools/deck/deck.py). */
    place: { width: 3.86, height: 2.9 },
    caption: (organisation: string): string => `${organisation} venue logo`,
    used: 'every event at their venue uses it',
    /** The card is dark, and nothing measures a logo: said to the organiser, who sees it. */
    note: 'The card is dark: a logo in dark letters on a transparent background will not be readable there.',
  },
  /** Beside the MongoDB logo at the foot of a talk slide whose title half is dark: talks 1, 3, ... "dark" is what it is
   * put ON, so only "dark background" says it: a "dark logo" may be either, and is asked about. */
  talkDark: {
    name: 'talk slides, dark background',
    written: String.raw`(?:talk\s+slides?,?\s+(?:(?:on|with)\s+)?(?:an?\s+)?)?(?:dark\s+background|т[её]мн\p{L}*\s+(?:фон|тл)\p{L}*)`,
    /** PARTNER_PLACE in tools/deck/deck.py. */
    place: { width: 3.2, height: 0.96 },
    caption: (organisation: string): string => `${organisation} logo for a dark background`,
    used: 'every event they co-host uses it, on talks 1, 3 and so on',
    note: 'It goes on the dark side of the slide: its letters have to be light.',
  },
  /** The same place where the title half is light: talks 2, 4, ... */
  talkLight: {
    name: 'talk slides, light background',
    written: String.raw`(?:talk\s+slides?,?\s+(?:(?:on|with)\s+)?(?:an?\s+)?)?(?:light\s+background|(?:светл|світл)\p{L}*\s+(?:фон|тл)\p{L}*)`,
    place: { width: 3.2, height: 0.96 },
    caption: (organisation: string): string => `${organisation} logo for a light background`,
    used: 'every event they co-host uses it, on talks 2, 4 and so on',
    note: 'It goes on the light side of the slide: its letters have to be dark.',
  },
} as const satisfies Record<
  string,
  {
    name: string;
    written: string;
    place: { width: number; height: number };
    caption: (organisation: string) => string;
    /** Where it shows from now on: it is the organisation's, not an event's. */
    used: string;
    note?: string;
  }
>;

export type LogoPurpose = keyof typeof LOGO_PURPOSES;
export const PURPOSES = Object.keys(LOGO_PURPOSES) as [LogoPurpose, ...LogoPurpose[]];

export const isPurpose = (s: string | undefined): s is LogoPurpose =>
  s !== undefined && Object.hasOwn(LOGO_PURPOSES, s);
export const purposeName = (p: LogoPurpose): string => LOGO_PURPOSES[p].name;
export const logoCaption = (organisation: string, p: LogoPurpose): string =>
  LOGO_PURPOSES[p].caption(organisation);
/** What the organiser has to know about the place, if anything. */
export const purposeNote = (p: LogoPurpose): string | undefined => {
  const row = LOGO_PURPOSES[p];
  return 'note' in row ? row.note : undefined;
};
/** '"<organisation> logo for the main slide" or "<organisation> venue logo"' */
export const captionExamples = (organisation = '<organisation>'): string =>
  PURPOSES.map((p) => `"${logoCaption(organisation, p)}"`).join(' or ');
/** "The ones there are: the main slide; the venue card; ..." */
export const purposeList = (): string =>
  `The ones there are: ${PURPOSES.map(purposeName).join('; ')}.`;

export const logoFor = (
  o: Pick<Organisation, 'logos'>,
  purpose: LogoPurpose,
): LogoFile | undefined => o.logos?.[purpose];

/** When the logo an organisation has for each purpose was saved. */
export const heldLogos = (
  o: Pick<Organisation, 'logos'> | undefined,
): Partial<Record<LogoPurpose, string>> =>
  Object.fromEntries(
    PURPOSES.flatMap((p) => {
      const at = o && logoFor(o, p)?.addedAt;
      return at ? [[p, at]] : [];
    }),
  );
