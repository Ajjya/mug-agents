import { join } from 'node:path';
import { organisationNamed } from '../domain/event-identity.js';
import {
  captionExamples,
  LOGO_PURPOSES,
  logoFor,
  purposeName,
  type LogoPurpose,
} from '../domain/organisation-logo.js';
import type { LogoFile, Organisation } from '../domain/organisation.schema.js';
import type { LogoPayload, Surface } from '../domain/proposal.schema.js';
import { storeOrganisationLogo } from '../events/material.js';
import { declareWrite } from '../record/provenance.js';
import type { OrganisationsRepository } from '../repositories/organisations.repository.js';
import { PREPOSITION, purposeInCaption, type CaptionPurpose } from './logo-purpose.js';
import { closestOrganisations } from './note/guards.js';

/**
 * M12: a picture whose caption says it is an organisation's logo and what it is for ("Lisbon JUG logo for the main
 * slide"). The caption is read in code, no model. The logo is the organisation's, not an event's.
 *
 * A name that is not a stored one is asked about ("is this X?"), closest first. Nothing here creates an organisation:
 * that is how a duplicate was made on 16 Dec.
 */

/** Words that make a captioned picture a receipt, whatever else it says. */
export const RECEIPT_WORDS =
  /€|\b(eur|receipt|invoice|recibo|fatura|expense|paid|dinner|lunch|taxi)\b/i;
const LOGO = /\blogo(?:tipo|s)?\b/i;
const LEAD =
  /^(?:(?:here(?:['’]s| is)|this is|attached|new|updated|the|a|an|our|their|of|for|from|do|da|de)(?:\s+|$))+/i;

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

/** "<whose> logo for <something>": after the word, with whose it is already said, it is what the logo is for. */
const TAIL = new RegExp(
  String.raw`^(.*\blogo(?:tipo|s)?)\b[\s.,:;–—-]*${PREPOSITION}(.{1,60}?)[\s.!?]*$`,
  'isu',
);

/**
 * Whose logo it is, and what for. A stored name that has the words of a purpose in it is a name. "Logo for Marmalade
 * Works" names whose it is, not a purpose.
 */
export function readCaption(
  caption: string,
  organisations: readonly Organisation[],
): { name?: string } & Omit<CaptionPurpose, 'rest'> {
  const whole = nameInCaption(caption);
  // "Main Slide Club logo": the words are the name's own.
  if (whole && purposeInCaption(whole).rest !== whole && organisationNamed(organisations, whole))
    return { name: whole };
  const { rest, ...said } = purposeInCaption(caption);
  const tail = TAIL.exec(rest);
  const whose = tail && nameInCaption(tail[1] ?? '');
  if (whose && closestOrganisations(organisations, whose).length > 0)
    return {
      name: whose,
      ...(said.purpose || said.unknown ? said : { unknown: (tail[2] ?? '').trim() }),
    };
  const name = nameInCaption(rest);
  return { ...(name ? { name } : {}), ...said };
}

/**
 * A text message that is only such a caption, with no picture: the name it gives, when an organisation is close to it.
 * A note that mentions a logo ("they will send the logo on Friday") is a note.
 */
export function captionWithoutPicture(
  message: string,
  organisations: readonly Organisation[],
): string | undefined {
  const text = purposeInCaption(message.trim())
    .rest.replace(/[\s,;:()–—-]+$/, '')
    .trim();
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
  `No picture came with this, so nothing was saved. I cannot tell which picture a separate message is about. Send the picture again, with ${captionExamples(name)} as its caption, in one message.`;

/** What to say when a picture with no caption was not a receipt. */
export const CAPTION_HINT = `If it was a logo or a speaker's photo, send it again with a caption in the same message: ${captionExamples()}, or "photo of <speaker>".`;

// ---- the shape -------------------------------------------------------------------------------------------

/** A logo that covers less of its place's width than this is a mark too narrow for it: 1.5 : 1 on the main slide. */
const NARROW = 0.384;

export const aspectRatio = (s: { width: number; height: number }): number =>
  Math.round((s.width / s.height) * 1000) / 1000;

/** How the logo sits in its place: as large as it goes whole, never stretched, never cropped. */
export function fitted(
  ratio: number,
  purpose: LogoPurpose,
): { width: number; height: number; share: number } {
  const { place } = LOGO_PURPOSES[purpose];
  const width = Math.min(place.width, place.height * ratio);
  return { width, height: width / ratio, share: width / place.width };
}

/** Too narrow for that place. The venue card is nearly square itself, and a square logo is at home on it. */
export const isTooNarrow = (ratio: number, purpose: LogoPurpose): boolean =>
  fitted(ratio, purpose).share < NARROW;

const inches = (n: number): string => n.toFixed(2);
const size = (ratio: number, purpose: LogoPurpose): string => {
  const f = fitted(ratio, purpose);
  const { place } = LOGO_PURPOSES[purpose];
  return `${inches(f.width)} × ${inches(f.height)} in, in a place ${inches(place.width)} × ${inches(place.height)} in`;
};

/** "On the main slide it is 3.67 × 1.18 in, in a place ...: it fills the height of its place and 80% of the width." */
export function onSlide(ratio: number, purpose: LogoPurpose): string {
  const { share, height } = fitted(ratio, purpose);
  const wide = Math.round(share * 100);
  const high = Math.round((height / LOGO_PURPOSES[purpose].place.height) * 100);
  const fill =
    wide >= 98 && high >= 98
      ? 'it fills its place'
      : wide < 98
        ? `it fills the height of its place and ${String(wide)}% of the width`
        : `it fills the width of its place and ${String(high)}% of the height`;
  return `On ${purposeName(purpose)} it is ${size(ratio, purpose)}: ${fill}.`;
}

export const squareWarning = (ratio: number, purpose: LogoPurpose): string =>
  `It is ${ratio > 0.8 ? 'roughly square' : 'taller than it is wide'}, so it will not fill its place on ${purposeName(purpose)}: it takes up ${String(Math.round(fitted(ratio, purpose).share * 100))}% of the width (${size(ratio, purpose)}). It is never stretched or cropped.`;

// ---- which organisation ----------------------------------------------------------------------------------

type WhichOrganisation =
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

/** What Save did: where the files are now. They were moved out of staging. */
export type WrittenLogo = Pick<LogoPayload, 'file' | 'original'>;

/**
 * Puts a logo, and the vector file it was drawn from, in the organisation's own folder, for one purpose. Returns what goes
 * on the record for it, and what puts staged files back if it is then not set.
 */
export function storeLogo(
  organisationId: string,
  purpose: LogoPurpose,
  logo: { file: string; original?: string; width: number; height: number },
  opts: { root: string; now: Date },
): { logo: LogoFile; putBack: () => void } {
  const { putBack, ...stored } = storeOrganisationLogo(
    organisationId,
    purpose,
    join(opts.root, logo.file),
    {
      ...opts,
      ...(logo.original ? { original: join(opts.root, logo.original) } : {}),
    },
  );
  return {
    logo: { ...stored, addedAt: opts.now.toISOString(), aspectRatio: aspectRatio(logo) },
    putBack,
  };
}

/** The organisation's logos with this one in its place: the others are as they were. */
export const withLogo = (
  o: Pick<Organisation, 'logos'>,
  purpose: LogoPurpose,
  logo: LogoFile,
): Required<Pick<Organisation, 'logos'>> => ({ logos: { ...o.logos, [purpose]: logo } });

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
): Promise<WrittenLogo> {
  const { organisationId: id, purpose, file, original, width, height } = payload;
  if (!id) throw new Error('which organisation is not answered yet');
  if (!purpose) throw new Error('which slide it is for is not answered yet');
  const { logo, putBack } = storeLogo(
    id,
    purpose,
    { file, width, height, ...(original ? { original } : {}) },
    { root: deps.root, now: deps.now() },
  );
  const org = await declareWrite(
    {
      via: 'note',
      proposalId,
      source: { kind: 'note', proposalId, quote: payload.caption, surface },
    },
    () => deps.organisations.updateWithRetry(id, (o) => withLogo(o, purpose, logo)),
  ).catch((err: unknown) => {
    putBack();
    throw err;
  });
  if (!org) {
    putBack();
    throw new Error('the organisation is no longer stored');
  }
  if (logoFor(org, purpose)?.path !== logo.path) throw new Error('it is not on the organisation');
  return { file: logo.path, ...(logo.original ? { original: logo.original } : {}) };
}
