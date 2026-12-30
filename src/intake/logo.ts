import { join } from 'node:path';
import { organisationNamed } from '../domain/event-identity.js';
import { LOGO_FIELD, type Background } from '../domain/organisation-logo.js';
import type { Organisation, OrganisationPatch } from '../domain/organisation.schema.js';
import type { LogoPayload, Surface } from '../domain/proposal.schema.js';
import { storeOrganisationLogo } from '../events/material.js';
import { declareWrite } from '../record/provenance.js';
import type { OrganisationsRepository } from '../repositories/organisations.repository.js';
import { closestOrganisations } from './note/guards.js';

/**
 * M12: a picture whose caption says it is an organisation's logo ("Lisbon JUG logo"). The caption is read in code, no
 * model. The logo is the organisation's, not an event's.
 *
 * A name that is not a stored one is asked about ("is this X?"), closest first. Nothing here creates an organisation:
 * that is how a duplicate was made on 16 Dec.
 */

/** Words that make a captioned picture a receipt, whatever else it says. */
export const RECEIPT_WORDS =
  /€|\b(eur|receipt|invoice|recibo|fatura|expense|paid|dinner|lunch|taxi)\b/i;
const LOGO = /\blogo(?:tipo|s)?\b/i;
const LEAD =
  /^(?:(?:here(?:['’]s| is)|this is|attached|new|updated|the|a|an|our|their|of|for|from|do|da|de)\s+)+/i;

export const isLogoCaption = (caption: string): boolean =>
  LOGO.test(caption) &&
  !RECEIPT_WORDS.test(caption) &&
  !/\b(photo of|headshot|portrait)\b/i.test(caption);

/** The organisation's name as the caption writes it: the clause with "logo" in it, without that word. */
export function nameInCaption(caption: string): string | undefined {
  const bare = (s: string): string =>
    s
      .replace(new RegExp(LOGO.source, 'gi'), ' ')
      .replace(/["“”«»()]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(LEAD, '')
      .replace(/(?:['’]s)?[\s.,:;!?–—-]*$/i, '')
      .replace(/^[\s.,:;!?–—-]+/, '')
      .trim();
  const clause = caption.split(/[\n,;:!?]|\.(?:\s|$)/).find((c) => LOGO.test(c)) ?? caption;
  const name = bare(clause) || bare(caption);
  return /\p{L}/u.test(name) ? name : undefined;
}

/**
 * A text message that is only such a caption, with no picture: the name it gives, when an organisation is close to it.
 * A note that mentions a logo ("they will send the logo on Friday") is a note.
 */
export function captionWithoutPicture(
  text: string,
  organisations: readonly Organisation[],
): string | undefined {
  if (!isLogoCaption(text) || text.includes('\n')) return undefined;
  if (!/^\S+(?:\s+\S+){0,5}\s+logo[.!]?$|^(?:the\s+)?logo\s+(?:of|for|from)\s/i.test(text.trim()))
    return undefined;
  if (
    /\b(needs?|sends?|sent|ask(?:ed)?|waiting|get|got|missing|has|have|is|was|will|please|no|not)\b/i.test(
      text,
    )
  )
    return undefined;
  const name = nameInCaption(text);
  return name && closestOrganisations(organisations, name).length > 0 ? name : undefined;
}

export const pictureMissing = (name: string): string =>
  `No picture came with this, so nothing was saved. I cannot tell which picture a separate message is about. Send the picture again, with "${name} logo" as its caption, in one message.`;

/** What to say when a picture with no caption was not a receipt. */
export const CAPTION_HINT =
  'If it was a logo or a speaker\'s photo, send it again with a caption in the same message: "<organisation> logo", or "photo of <speaker>".';

// ---- the shape -------------------------------------------------------------------------------------------

/** The second logo's place on the kit's joint opening slide, in inches. */
export const SLOT = { width: 4.61, height: 1.18 };
/** Narrower than this it is a square mark, not a lockup: it covers little more than a third of the place, or less. */
const ROUGHLY_SQUARE = 1.5;

export const aspectRatio = (s: { width: number; height: number }): number =>
  Math.round((s.width / s.height) * 1000) / 1000;

/** How the logo sits in its place: as large as it goes whole, never stretched, never cropped. */
export function fitted(ratio: number): { width: number; height: number; share: number } {
  const width = Math.min(SLOT.width, SLOT.height * ratio);
  return { width, height: width / ratio, share: width / SLOT.width };
}

export const isRoughlySquare = (ratio: number): boolean => ratio < ROUGHLY_SQUARE;

const inches = (n: number): string => n.toFixed(2);
export function sizeOnSlide(ratio: number): string {
  const f = fitted(ratio);
  return `${inches(f.width)} × ${inches(f.height)} in, in a place ${inches(SLOT.width)} × ${inches(SLOT.height)} in`;
}

/** Whether it fills its place, in a few words. */
export function fill(ratio: number): string {
  const { share, height } = fitted(ratio);
  const wide = Math.round(share * 100);
  const high = Math.round((height / SLOT.height) * 100);
  if (wide >= 98 && high >= 98) return 'it fills its place';
  return wide < 98
    ? `it fills the height of its place and ${String(wide)}% of the width`
    : `it fills the width of its place and ${String(high)}% of the height`;
}

export const squareWarning = (ratio: number): string =>
  `It is ${ratio > 0.8 ? 'roughly square' : 'taller than it is wide'}, so it will not fill its place on the opening slide: it takes up ${String(Math.round(fitted(ratio).share * 100))}% of the width (${sizeOnSlide(ratio)}). It is never stretched or cropped.`;

// ---- which background ------------------------------------------------------------------------------------

/** At most this is mostly dark ink; at least that is mostly white. Between them it is not known, and only asked. */
const DARK_INK = 0.35;
const WHITE_INK = 0.75;

/** Which background it looks made for, and why. A proposal: the organiser always answers. */
export function proposeBackground(m: {
  luminance?: number | undefined;
  opaque?: boolean | undefined;
}): {
  background?: Background;
  why: string;
} {
  const l = m.luminance;
  if (l === undefined)
    return { why: 'Its colours could not be measured, so I cannot propose one.' };
  const mean = `mean luminance ${l.toFixed(2)}, where 0 is black and 1 is white`;
  if (m.opaque)
    return {
      why: `It has no transparent background: its own will show as a box on the slide, and I cannot tell its ink from it (${mean}).`,
    };
  if (l <= DARK_INK)
    return {
      background: 'light',
      why: `Mostly dark ink (${mean}): it looks like the version for light backgrounds.`,
    };
  if (l >= WHITE_INK)
    return {
      background: 'dark',
      why: `Mostly white (${mean}): it looks like the version for dark backgrounds.`,
    };
  return { why: `A mid-tone (${mean}): I cannot tell which background it is for.` };
}

// ---- which organisation ----------------------------------------------------------------------------------

export type WhichOrganisation =
  { organisationId: string; organisation: string } | { near: { id: string; name: string }[] };

/** Named exactly (a name or an alias), or the closest ones to ask about, closest first. */
export function whichOrganisation(
  name: string,
  organisations: readonly Organisation[],
): WhichOrganisation {
  const o = organisationNamed(organisations, name);
  return o
    ? { organisationId: o._id, organisation: o.name }
    : { near: closestOrganisations(organisations, name).map((x) => ({ id: x._id, name: x.name })) };
}

export const noneOfThem = (name: string): string =>
  `Not saved: no stored organisation is "${name}". I do not create one from a logo. If it is stored under another name, send the picture again with that name; if it is new, add it with a note first ("${name} is co-hosting ..."), then send the logo.`;

/**
 * Puts one version of the logo, and the vector file it was drawn from, in the organisation's own folder. Returns the field
 * to set: that version's only, so the other is never touched.
 */
export function storeLogoVersion(
  organisationId: string,
  background: Background,
  logo: { file: string; original?: string; width: number; height: number },
  opts: { root: string; now: Date },
): OrganisationPatch {
  const stored = storeOrganisationLogo(organisationId, background, join(opts.root, logo.file), {
    ...opts,
    ...(logo.original ? { original: join(opts.root, logo.original) } : {}),
  });
  return {
    [LOGO_FIELD[background]]: {
      ...stored,
      addedAt: opts.now.toISOString(),
      aspectRatio: aspectRatio(logo),
    },
  };
}

/** Save: the files are stored, and the organisation points at them. */
export async function writeLogo(
  proposalId: string,
  payload: LogoPayload,
  surface: Surface,
  deps: {
    organisations: Pick<OrganisationsRepository, 'updateWithRetry'>;
    root: string;
    now: () => Date;
  },
): Promise<void> {
  const { organisationId: id, background, file, original, width, height } = payload;
  if (!id) throw new Error('which organisation is not answered yet');
  if (!background) throw new Error('which background it is for is not answered yet');
  const patch = storeLogoVersion(
    id,
    background,
    { file, width, height, ...(original ? { original } : {}) },
    { root: deps.root, now: deps.now() },
  );
  const org = await declareWrite(
    {
      via: 'note',
      proposalId,
      source: { kind: 'note', proposalId, quote: payload.caption, surface },
    },
    () => deps.organisations.updateWithRetry(id, () => patch),
  );
  if (!org) throw new Error('the organisation is no longer stored');
}
