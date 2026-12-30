import type { LogoFile, Organisation } from './organisation.schema.js';

/**
 * M12: an organisation has one logo per PURPOSE: what it is for, in the organiser's words. A slide takes the logo for its
 * own purpose. There is no fallback: another purpose's logo is never used in its place, and none is made from another.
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
  },
} as const satisfies Record<
  string,
  { name: string; written: string; place: { width: number; height: number } }
>;

export type LogoPurpose = keyof typeof LOGO_PURPOSES;
export const PURPOSES = Object.keys(LOGO_PURPOSES) as [LogoPurpose, ...LogoPurpose[]];

export const isPurpose = (s: string | undefined): s is LogoPurpose =>
  s !== undefined && Object.hasOwn(LOGO_PURPOSES, s);
export const purposeName = (p: LogoPurpose): string => LOGO_PURPOSES[p].name;
/** "The ones there are: the main slide." */
export const purposeList = (): string =>
  `The ones there are: ${PURPOSES.map(purposeName).join(', ')}.`;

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
