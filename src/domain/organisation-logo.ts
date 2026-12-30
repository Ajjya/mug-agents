import type { LogoFile, Organisation } from './organisation.schema.js';
import type { LogoPayload } from './proposal.schema.js';

/**
 * M12: an organisation's logo comes in two versions, and a slide takes the one for the panel its place is on. There is no
 * fallback: the other version is never used in its place, and never recoloured, inverted or boxed to become it.
 */

/** The background a version is FOR: dark ink is for a light one. */
export const BACKGROUNDS = ['light', 'dark'] as const;
export type Background = (typeof BACKGROUNDS)[number];

export const otherBackground = (b: Background): Background => (b === 'light' ? 'dark' : 'light');
export const LOGO_FIELD = { light: 'logoForLight', dark: 'logoForDark' } as const;

export const logoFor = (
  o: Pick<Organisation, 'logoForLight' | 'logoForDark'>,
  panel: Background,
): LogoFile | undefined => o[LOGO_FIELD[panel]];

/** The panel behind the co-host's logo on the kit's joint opening slide: the kit's own logo there is in dark ink. */
export const OPENING_PANEL: Background = 'light';

/** The other background, while one tap still corrects how a word was read. */
export const correctionOf = (l: LogoPayload): Background | undefined =>
  l.unasked && l.saved && l.claim && (l.claim.bare || l.claim.from === 'filename')
    ? otherBackground(l.claim.background)
    : undefined;

/** When each version an organisation has was saved. */
export const storedVersions = (o: Organisation | undefined): { light?: string; dark?: string } =>
  Object.fromEntries(
    BACKGROUNDS.flatMap((b) => {
      const at = o && logoFor(o, b)?.addedAt;
      return at ? [[b, at]] : [];
    }),
  );
