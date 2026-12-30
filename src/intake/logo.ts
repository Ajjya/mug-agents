import { join } from 'node:path';
import { organisationNamed } from '../domain/event-identity.js';
import { LOGO_FIELD, logoFor, type Background } from '../domain/organisation-logo.js';
import type { LogoFile, Organisation, OrganisationPatch } from '../domain/organisation.schema.js';
import type { LogoPayload, Surface } from '../domain/proposal.schema.js';
import { storeOrganisationLogo } from '../events/material.js';
import { declareWrite } from '../record/provenance.js';
import type { OrganisationsRepository } from '../repositories/organisations.repository.js';
import { withUnset } from '../repositories/base.repository.js';
import { backgroundInCaption, type BackgroundClaim } from './logo-background.js';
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
 * Whose logo it is, and the background it is said to be for. A stored name that has the word in it ("Bright Light") is a
 * name, not a background.
 */
export function readCaption(
  caption: string,
  organisations: readonly Organisation[],
): { name?: string; claim?: BackgroundClaim } {
  const { claim, rest } = backgroundInCaption(caption);
  const whole = nameInCaption(caption);
  const name = nameInCaption(rest);
  if (whole && whole !== name && organisationNamed(organisations, whole)) return { name: whole };
  return { ...(name ? { name } : {}), ...(claim ? { claim } : {}) };
}

/**
 * A text message that is only such a caption, with no picture: the name it gives, when an organisation is close to it.
 * A note that mentions a logo ("they will send the logo on Friday") is a note.
 */
export function captionWithoutPicture(
  message: string,
  organisations: readonly Organisation[],
): string | undefined {
  const text = backgroundInCaption(message.trim())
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
export function proposeBackground(m: Measured): { background?: Background; why: string } {
  const l = m.luminance;
  if (l === undefined) return { why: 'Its colours could not be measured.' };
  const mean = `mean luminance ${l.toFixed(2)}, where 0 is black and 1 is white`;
  if (m.opaque)
    return {
      why: `It has no transparent background: its own will show as a box on the slide, and I cannot tell its ink from it (${mean}).`,
    };
  if (l <= DARK_INK) return { background: 'light', why: `mostly dark ink (${mean})` };
  if (l >= WHITE_INK) return { background: 'dark', why: `mostly white (${mean})` };
  return { why: `It is a mid-tone (${mean}), which could go on either background.` };
}
interface Measured {
  luminance?: number | undefined;
  opaque?: boolean | undefined;
}

/** How a claim was read, as the start of a sentence. */
const reading = (c: BackgroundClaim): string => {
  const read = `which I read as for a ${c.background} background`;
  if (c.from === 'filename') return `The file's name says "${c.words}", ${read}`;
  return c.bare ? `You wrote "${c.words}", ${read}` : `You said for a ${c.background} background`;
};

export interface Reconciled {
  /** Nothing speaks against it: saved without asking. */
  save?: Background;
  /** The button to put first when it is asked. */
  first: Background;
  /** What was said and what was measured, where the organiser has something to learn from it. */
  say?: string;
}

/**
 * What was written against what was measured. They agree: saved. They disagree: both are shown and it is asked. Where the
 * measure cannot tell, the caption is enough; a file's name is only a hint, and is not.
 */
export function reconcile(l: Measured & { claim?: BackgroundClaim | undefined }): Reconciled {
  const m = proposeBackground(l);
  const c = l.claim;
  if (!c)
    return {
      first: m.background ?? 'light',
      say: m.background
        ? `This is ${m.why}: it looks made for a ${m.background} background.`
        : m.why,
    };
  if (m.background && m.background !== c.background)
    return {
      first: m.background,
      say: `${reading(c)}, but this is ${m.why}, which goes on a ${m.background} one. Which is it?`,
    };
  if (!m.background && c.from === 'filename')
    return { first: c.background, say: `${reading(c)}. That is only a hint. ${m.why}` };
  const said = [
    ...(c.bare || c.from === 'filename' ? [`${reading(c)}.`] : []),
    ...(m.background ? [] : [`I went by your caption, which I could not check. ${m.why}`]),
  ];
  return {
    save: c.background,
    first: c.background,
    ...(said.length > 0 ? { say: said.join(' ') } : {}),
  };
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
 * to set (that version's only, so the other is never touched), and what puts staged files back if it is then not set.
 */
export function storeLogoVersion(
  organisationId: string,
  background: Background,
  logo: { file: string; original?: string; width: number; height: number },
  opts: { root: string; now: Date },
): { patch: OrganisationPatch; path: string; original?: string; putBack: () => void } {
  const { putBack, ...stored } = storeOrganisationLogo(
    organisationId,
    background,
    join(opts.root, logo.file),
    {
      ...opts,
      ...(logo.original ? { original: join(opts.root, logo.original) } : {}),
    },
  );
  return {
    patch: {
      [LOGO_FIELD[background]]: {
        ...stored,
        addedAt: opts.now.toISOString(),
        aspectRatio: aspectRatio(logo),
      },
    },
    ...stored,
    putBack,
  };
}

export type SavedLogo = NonNullable<LogoPayload['saved']>;

/** What Save did, and where the files are now: they were moved, and a correction reads them from there. */
export type WrittenLogo = Pick<LogoPayload, 'file' | 'original'> & { saved: SavedLogo };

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
  /** The version saved a moment ago under the wrong background: taken off, and what it replaced put back. */
  wrong?: { background: Background } & SavedLogo,
): Promise<WrittenLogo> {
  const { organisationId: id, background, file, original, width, height } = payload;
  if (!id) throw new Error('which organisation is not answered yet');
  if (!background) throw new Error('which background it is for is not answered yet');
  const { patch, putBack, ...at } = storeLogoVersion(
    id,
    background,
    { file, width, height, ...(original ? { original } : {}) },
    { root: deps.root, now: deps.now() },
  );
  let before: LogoFile | undefined;
  const org = await declareWrite(
    {
      via: 'note',
      proposalId,
      source: { kind: 'note', proposalId, quote: payload.caption, surface },
    },
    () =>
      deps.organisations.updateWithRetry(id, (o) => {
        before = logoFor(o, background);
        if (!wrong) return patch;
        if (logoFor(o, wrong.background)?.path !== wrong.path)
          throw new Error(`another one was saved for ${wrong.background} backgrounds since`);
        const field = LOGO_FIELD[wrong.background];
        return wrong.before ? { ...patch, [field]: wrong.before } : withUnset(patch, [field]);
      }),
  ).catch((err: unknown) => {
    putBack();
    throw err;
  });
  if (!org) {
    putBack();
    throw new Error('the organisation is no longer stored');
  }
  const path = logoFor(org, background)?.path;
  if (!path) throw new Error('it is not on the organisation');
  return {
    saved: { path, ...(before ? { before } : {}) },
    file: at.path,
    ...(at.original ? { original: at.original } : {}),
  };
}
