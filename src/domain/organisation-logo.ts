import type { LogoFile, Organisation } from './organisation.schema.js';
import type { LogoPayload } from './proposal.schema.js';

/**
 * M12: an organisation's logo comes in two versions, and a slide takes the one LOGO_SLOTS names for its place. There is no
 * fallback: the other version is never used in its place, and never recoloured, inverted or boxed to become it.
 */

/** The background a version is FOR: dark ink is for a light one. */
export const BACKGROUNDS = ['light', 'dark'] as const;
export type Background = (typeof BACKGROUNDS)[number];

export const otherBackground = (b: Background): Background => (b === 'light' ? 'dark' : 'light');
export const LOGO_FIELD = { light: 'logoForLight', dark: 'logoForDark' } as const;

export const logoFor = (
  o: Pick<Organisation, 'logoForLight' | 'logoForDark'>,
  background: Background,
): LogoFile | undefined => o[LOGO_FIELD[background]];

/**
 * Every place for an organisation's logo in the kit, and the version it takes. Decided by eye, not measured: the kit is
 * fixed, and a build stops when its SHA-256 is another (DECK_KIT_SHA256), which is when to look at these again. A new place
 * is a new row.
 */
export const LOGO_SLOTS = {
  /** The co-host's, on the joint opening slide: that area is dark. */
  jointOpening: 'dark',
} as const satisfies Record<string, Background>;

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
