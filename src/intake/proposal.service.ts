import { resolve } from 'node:path';
import type { Event } from '../domain/event.schema.js';
import {
  correctionOf,
  LOGO_SLOTS,
  otherBackground as other,
  storedVersions,
  type Background,
} from '../domain/organisation-logo.js';
import type { Organisation } from '../domain/organisation.schema.js';
import type { MailFactState, MailItem } from '../domain/mail.schema.js';
import type { Want } from '../events/readiness.js';
import {
  isSettled,
  PROPOSAL_LIFETIME_MS,
  type HistoryEntry,
  type MailPayload,
  type NotePayload,
  type Origin,
  type Proposal,
  type ProposalPatch,
  type ReceiptPayload,
  type Surface,
} from '../domain/proposal.schema.js';
import type { Speaker } from '../domain/speaker.schema.js';
import type { EventCandidate, ProposedField, Question } from '../domain/telegram.schema.js';
import { describeDuplicate, duplicateOf, type EventAdmin } from '../events/event-admin.js';
import { centsToText } from '../events/expense-rules.js';
import { sha256 } from '../events/receipt-files.js';
import { utcToLocal } from '../events/local-time.js';
import { dayMonth } from '../events/readiness.js';
import { verbatimIn, type NoteIntake } from '../events/speaker-intake.js';
import { ThreadBusyError, withLock, type ThreadLock } from '../graph/thread-lock.js';
import { findBankDetails } from '../privacy/bank-details.js';
import { VersionConflictError } from '../repositories/base.repository.js';
import {
  PartialWriteError,
  StaleProposalError,
  type Applied,
  type NoteToApply,
} from './note/apply.js';
import { matchEvent, type MatchableEvent, type MatchResult } from './note/event-match.js';
import { parseNoteDay } from './note/note-values.js';
import { clauseAround } from './note/guards.js';
import { saveIncomingPhoto } from '../events/material.js';
import { buildProposal } from './note/proposal.js';
import { answer, nextQuestion, questionsFor } from './note/questions.js';
import { coHostsAfter, heldAsRetraction, notRetractable, retract } from './note/retract.js';
import {
  isLive,
  liveItems,
  mailHeadline,
  questionsForAppended,
  renderMailItems,
  splitForWrite,
  writeLabel,
} from './mail/mail-proposal.js';
import type { ProposalsRepository } from './proposals.repository.js';
import {
  alreadyRecorded,
  MAX_RECEIPT_BYTES,
  missingForLine,
  saveIncoming,
  sniffReceipt,
  type ReceiptRead,
} from './receipt/receipt.js';
import { STALE_CLAIM_MS, WriteUnderWayError } from '../record/ledger.js';
import type { LogoPayload } from '../domain/proposal.schema.js';
import { LogoImageError, type LogoPreparer, type PreparedLogo } from '../events/logo-image.js';
import { stageFile, whyGone } from '../events/staging.js';
import { backgroundInFilename } from './logo-background.js';
import {
  aspectRatio,
  CAPTION_HINT,
  captionWithoutPicture,
  fill,
  isLogoCaption,
  isRoughlySquare,
  noneOfThem,
  pictureMissing,
  readCaption,
  reconcile,
  type SavedLogo,
  type WrittenLogo,
  RECEIPT_WORDS,
  sizeOnSlide,
  squareWarning,
  whichOrganisation,
} from './logo.js';

/**
 * M7: THE note pipeline, and the receipt pipeline beside it. One implementation; Telegram and the page are transports
 * over it and hold no logic of their own. Every write either surface makes goes through `submitNote`, `submitReceipt`
 * or `act` here.
 *
 * Pending state is the proposal document (src/domain/proposal.schema.ts), never a process: a note sent from the phone
 * can be confirmed on the laptop, and the reverse. Every action names the proposal's version it was shown; an action
 * on an older one is refused and the caller gets the proposal as it is now. Write first claims the proposal (pending ->
 * writing, one winner), then writes.
 */

export type Action =
  | { t: 'toggle'; field: number; to: boolean }
  | { t: 'answer'; question: number; option: number }
  | { t: 'yes'; candidate: number }
  | { t: 'no'; candidate: number }
  | { t: 'other' }
  | { t: 'new' }
  | { t: 'title'; title: string }
  | { t: 'date'; choice: number }
  | { t: 'confirm'; to: boolean }
  | { t: 'write' }
  /** M12: saves a logo, as the version for that background. */
  | { t: 'save'; background: Background }
  | { t: 'cancel' };

export interface ViewAction {
  label: string;
  action: Action;
}

/** A proposal as either surface shows it: the same words and the same buttons. */
export interface View {
  id: string;
  version: number;
  producer: Proposal['producer'];
  state: Proposal['state'];
  settled: boolean;
  text: string;
  actions: ViewAction[][];
  /** The proposal waits for typed text (the new event's title), not a button. */
  input?: 'title';
}

export interface ActOutcome {
  proposal: Proposal | null;
  /** A short line for the surface (Telegram's answerCallbackQuery, the page's toast). */
  notice?: string;
  /** Too much for a notice, which fades and is cut at 200 characters: Telegram sends it as a message. */
  tell?: string;
  /** Nothing changed: the action was refused (stale, settled, expired, not allowed). */
  refused?: boolean;
}

export interface IntakeWorld {
  events(): Promise<Event[]>;
  event(id: string): Promise<Event>;
  organisations(): Promise<Organisation[]>;
  speakers(): Promise<Speaker[]>;
  /** `missing` for one event, rendered. */
  missing(event: Event): Promise<string>;
  /** M9: the fields a producer may fill on this event, and who waits on each (readiness.ts `wants`). */
  wants(event: Event): Promise<Want[]>;
  /** M8: approval requests waiting with a draft to each speaker of the event, by speaker id (lower case). */
  waitingDrafts?(eventId: string): Promise<ReadonlyMap<string, readonly string[]>>;
}

/** M9: what a fact became when its mail proposal was written, declined, or closed. */
export interface MailOutcome {
  factId: string;
  state: MailFactState;
  proposalId: string;
  why?: string;
}

export interface IntakeDeps {
  proposals: ProposalsRepository;
  world: IntakeWorld;
  admin: EventAdmin;
  /** The model call that reads a note (speaker intake). The note is masked there. */
  extract: (note: string) => Promise<NoteIntake>;
  applyNote: (note: NoteToApply) => Promise<Applied>;
  /** Reads a receipt file (text, model reading, plan, description). */
  readReceipt: (absPath: string, opts?: { sentAsPhoto?: boolean }) => Promise<ReceiptRead>;
  /** Writes a receipt's line to its event. */
  writeReceipt: (
    proposalId: string,
    payload: ReceiptPayload,
    event: Event,
  ) => Promise<{ event: Event; path: string }>;
  /** M12: draws a vector logo, and measures any. Throws LogoImageError. */
  prepareLogo: LogoPreparer;
  /** M12: puts a logo on its organisation. */
  writeLogo: (
    proposalId: string,
    payload: LogoPayload,
    surface: Surface,
    wrong?: { background: Background } & SavedLogo,
  ) => Promise<WrittenLogo>;
  /** M9: writes a mail proposal's ticked items, each declared with its message and sentence. */
  applyMail: (input: {
    proposalId: string;
    eventId: string;
    surface: Surface;
    items: MailItem[];
  }) => Promise<Applied>;
  /** M9: records on the facts what their items became (written, declined, superseded...). */
  settleMailFacts: (outcomes: MailOutcome[]) => Promise<void>;
  lock: ThreadLock;
  timeZone: string;
  now: () => Date;
  /** Counts and states only: never the text of a note. */
  log: (line: string) => void;
  /** The repository root: private/ lives under it. */
  root: string;
}

export const TITLE_PROMPT =
  "Reply with the new event's title. It is published: it is the Luma event name and the brief's heading.";

/** A note's photo before its file is written. */
const SAVING = '(saving)';

const BANK_REFUSAL =
  'This note has a bank detail in it (an IBAN or account number). It is not stored and not read. Send it again without.';

/** Said outright when a photo read back too little: it was a photo, and a file is what to send. */
export const shortPhotoMessage = (lines: number): string =>
  `This was sent as a photo, and Telegram shrinks photos: only ${String(lines)} line(s) of it could be read, too few to propose an expense line from. Send the same receipt again as a file (📎 → File), which keeps it full size. ${CAPTION_HINT}`;

export class ProposalService {
  constructor(private readonly d: IntakeDeps) {}

  // ---- reading ------------------------------------------------------------------------------------

  async get(id: string): Promise<Proposal | null> {
    return await this.d.proposals.findById(id);
  }

  async open(): Promise<Proposal[]> {
    return await this.d.proposals.open();
  }

  async changedSince(since: string): Promise<Proposal[]> {
    return await this.d.proposals.changedSince(since);
  }

  async all(): Promise<Proposal[]> {
    return await this.d.proposals.list();
  }

  /** The note waiting for a title that was asked on `surface`, most recent first. */
  async awaitingTitleOn(surface: Surface): Promise<Proposal | null> {
    const waiting = (await this.d.proposals.open()).filter(
      (p) =>
        p.state === 'awaiting_title' &&
        p.payload.kind === 'note' &&
        p.payload.titleAskedOn === surface,
    );
    return waiting.at(-1) ?? null;
  }

  upcomingSync(events: readonly Event[]): Event[] {
    const today = this.localDay(this.d.now().toISOString());
    return events
      .filter((e) => e.phase !== 'cancelled' && e.phase !== 'done')
      .filter((e) => !e.date || this.localDay(e.date) >= today)
      .sort((a, b) => (a.date ?? '9999').localeCompare(b.date ?? '9999'));
  }

  async upcoming(): Promise<Event[]> {
    return this.upcomingSync(await this.d.world.events());
  }

  label(e: Event): string {
    return `${e.title}${e.date ? ` (${dayMonth(this.localDay(e.date))})` : ' (no date)'}`;
  }

  /** `/missing <n>`: what upcoming event n still needs. */
  async missing(n: number): Promise<string | undefined> {
    const e = (await this.upcoming())[n - 1];
    return e ? `${e.title}\n\n${await this.d.world.missing(e)}` : undefined;
  }

  private localDay(iso: string): string {
    return utcToLocal(iso, this.d.timeZone).day;
  }

  private expired(p: Proposal): boolean {
    // M9: a mail proposal lapses with its event (the daily sweep), never after a day.
    if (p.payload.kind === 'mail') return false;
    return this.d.now().getTime() - new Date(p.payload.receivedAt).getTime() > PROPOSAL_LIFETIME_MS;
  }

  private entry(surface: Surface | 'system', what: string): HistoryEntry {
    // History lines are for the feed; one that would hold a bank detail is never stored.
    const safe = findBankDetails(what).length > 0 ? '(a line with a bank detail, not kept)' : what;
    return { at: this.d.now().toISOString(), surface, what: safe.slice(0, 2000) };
  }

  /** One write of a proposal, against the version the caller read: a later version refuses it. */
  private async save(
    p: Proposal,
    patch: ProposalPatch,
    surface: Surface | 'system',
    what?: string,
  ): Promise<Proposal> {
    const updated = await this.d.proposals.updateById(
      p._id,
      { ...patch, ...(what ? { history: [...p.history, this.entry(surface, what)] } : {}) },
      p.version,
    );
    if (!updated) throw new Error(`no proposal ${p._id}`);
    return updated;
  }

  // ---- a note arrives -------------------------------------------------------------------------------

  /**
   * Stores a note as a proposal, once per origin. A note with a bank detail is refused: not stored, not read. The
   * model is not called here: `process` does that (the page returns at once; Telegram waits for it).
   */
  async submitNote(input: {
    text: string;
    surface: Surface;
    origin: Origin;
    receivedAt: string;
    /** M12: the picture this note is the caption of: the photo of the speaker it names. */
    photo?: Buffer;
  }): Promise<{ proposal?: Proposal; refusal?: string }> {
    const text = input.text.trim();
    if (text === '') return { refusal: 'An empty note: nothing to read.' };
    if (findBankDetails(text).length > 0) {
      this.d.log('intake: a note with a bank detail was refused, not stored');
      return { refusal: BANK_REFUSAL };
    }
    const seen = await this.byOrigin(input.origin);
    if (seen) return { proposal: seen };
    if (!input.photo && isLogoCaption(text)) {
      const name = captionWithoutPicture(text, await this.d.world.organisations());
      if (name) return { refusal: pictureMissing(name) };
    }
    const proposal = await this.d.proposals.insert({
      producer: 'note',
      state: 'reading',
      origin: input.origin,
      payload: {
        kind: 'note',
        text,
        receivedAt: input.receivedAt,
        ...(input.photo ? { photo: SAVING } : {}),
        candidates: [],
        fields: [],
        notes: [],
      },
      history: [this.entry(input.surface, `note received${input.photo ? ', with a photo' : ''}`)],
    });
    if (!input.photo) return { proposal };
    const photo = saveIncomingPhoto(proposal._id, input.photo, { root: this.d.root });
    const { photo: _saving, ...rest } = proposal.payload as NotePayload;
    return {
      proposal: await this.save(
        proposal,
        { payload: { ...rest, ...(photo ? { photo } : {}) } },
        'system',
      ),
    };
  }

  /** Stores a receipt file (a photo or a document) as a proposal, once per origin. The bytes say what it is. */
  async submitReceipt(input: {
    bytes: Buffer;
    surface: Surface;
    origin: Origin;
    receivedAt: string;
    originalName?: string;
    sentAs?: 'photo' | 'file';
    photoSize?: { width: number; height: number };
  }): Promise<{ proposal?: Proposal; refusal?: string }> {
    if (input.bytes.length === 0) return { refusal: 'An empty file.' };
    if (input.bytes.length > MAX_RECEIPT_BYTES)
      return { refusal: 'Larger than 20 MB: not kept. Send a smaller photo or the PDF.' };
    const mime = sniffReceipt(input.bytes);
    if (!mime)
      return {
        refusal: 'A receipt is a PDF or a photo (JPEG, PNG, HEIC). This file is neither: not kept.',
      };
    const seen = await this.byOrigin(input.origin);
    if (seen) return { proposal: seen };
    const name = input.originalName?.trim();
    const safeName = name && findBankDetails(name).length === 0 ? name.slice(0, 120) : undefined;
    const placeholder = await this.d.proposals.insert({
      producer: 'receipt',
      state: 'reading',
      origin: input.origin,
      payload: {
        kind: 'receipt',
        receivedAt: input.receivedAt,
        mime,
        file: '(saving)',
        sha256: '0'.repeat(64),
        ...(safeName ? { originalName: safeName } : {}),
        ...(input.sentAs ? { sentAs: input.sentAs } : {}),
        ...(input.photoSize ? { photoSize: input.photoSize } : {}),
        flags: [],
        candidates: [],
        confirmed: false,
      },
      history: [this.entry(input.surface, `receipt received${safeName ? `: ${safeName}` : ''}`)],
    });
    const file = saveIncoming(this.d.root, placeholder._id, input.bytes, mime);
    const proposal = await this.save(
      placeholder,
      {
        payload: {
          ...(placeholder.payload as ReceiptPayload),
          file,
          sha256: sha256(resolve(this.d.root, file)),
        },
      },
      'system',
    );
    return { proposal };
  }

  /**
   * M12: a picture whose caption says it is a logo. Nothing is read by a model: the caption names the organisation, or
   * the closest stored ones are asked about.
   */
  async submitLogo(input: {
    bytes: Buffer;
    caption: string;
    surface: Surface;
    origin: Origin;
    receivedAt: string;
    sentAsPhoto?: boolean;
    /** The file's name: a hint of the background, when the caption says nothing of it. Not kept. */
    fileName?: string;
  }): Promise<{ proposal?: Proposal; refusal?: string; notSaved?: string }> {
    const caption = input.caption.trim();
    if (findBankDetails(caption).length > 0) return { refusal: BANK_REFUSAL };
    const seen = await this.byOrigin(input.origin);
    if (seen) return { proposal: seen };
    const organisations = await this.d.world.organisations();
    const { name, claim: said } = readCaption(caption, organisations);
    if (!name)
      return {
        refusal:
          'Not saved: the caption does not say whose logo it is. Send the picture again with "<organisation> logo" as its caption.',
      };
    const which = whichOrganisation(name, organisations);
    if ('near' in which && which.near.length === 0) return { refusal: noneOfThem(name) };
    let logo: PreparedLogo;
    try {
      logo = await this.d.prepareLogo(input.bytes);
    } catch (err) {
      if (err instanceof LogoImageError) return { refusal: `Not saved: ${err.message}` };
      throw err;
    }
    const { source, image, width, height, ink, liveText } = logo;
    const claim = said ?? (input.fileName ? backgroundInFilename(input.fileName) : undefined);
    const opts = { root: this.d.root };
    const proposal = await this.d.proposals.insert({
      producer: 'logo',
      state: 'pending',
      origin: input.origin,
      payload: {
        kind: 'logo',
        receivedAt: input.receivedAt,
        caption,
        name,
        file: stageFile('logo', image, source === 'jpeg' ? 'jpg' : 'png', opts),
        ...(source === 'svg' || source === 'pdf'
          ? { original: stageFile('logo', input.bytes, source, opts) }
          : {}),
        width,
        height,
        ...(ink ?? {}),
        ...(liveText ? { liveText } : {}),
        ...(claim ? { claim } : {}),
        ...(input.sentAsPhoto ? { sentAsPhoto: true } : {}),
        ...which,
        ...('near' in which
          ? {}
          : {
              stored: storedVersions(organisations.find((o) => o._id === which.organisationId)),
            }),
      },
      history: [this.entry(input.surface, `logo received, for "${name}"`)],
    });
    const r = await this.saveUnasked(proposal, input.surface);
    return {
      proposal: r?.proposal ?? proposal,
      ...(r?.refused ? { notSaved: r.tell ?? r.notice ?? 'Not saved.' } : {}),
    };
  }

  /**
   * Saves a logo without asking, when the organisation is known and what was said of the background agrees with what was
   * measured. A square one still waits: whether there is a horizontal version is a question of its own.
   */
  private async saveUnasked(p: Proposal, surface: Surface): Promise<ActOutcome | undefined> {
    if (p.payload.kind !== 'logo' || !p.payload.organisationId) return undefined;
    const { save } = reconcile(p.payload);
    if (!save || isRoughlySquare(aspectRatio(p.payload))) return undefined;
    return await this.saveLogo(p, { ...p.payload, background: save, unasked: true }, surface);
  }

  /** Puts it on the organisation, as the version for `l.background`. */
  private async saveLogo(
    p: Proposal,
    l: LogoPayload & { background: Background },
    surface: Surface,
  ): Promise<ActOutcome> {
    const b = l.background;
    const was = p.payload as LogoPayload;
    // Already written: this corrects it, so what was saved comes off in the same write.
    const wrong =
      p.state === 'written' && was.background && was.saved
        ? { background: was.background, ...was.saved }
        : undefined;
    const how = wrong ? 'corrected' : l.unasked ? 'read' : 'answered';
    const writing = await this.save(
      p,
      { state: 'writing' },
      surface,
      `${how}: for ${b} backgrounds`,
    );
    let written: WrittenLogo;
    try {
      written = await this.d.writeLogo(p._id, l, surface, wrong);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'an error';
      const back = p.state === 'written' ? 'written' : 'pending';
      return {
        proposal: await this.save(writing, { state: back }, surface, `not written: ${msg}`),
        ...notSaved(err, msg),
        refused: true,
      };
    }
    return {
      proposal: await this.save(
        writing,
        { state: 'written', payload: { ...l, ...written } },
        surface,
        `written: the logo of ${l.organisation ?? l.name}, for ${b} backgrounds`,
      ),
      notice: wrong ? 'Corrected.' : 'Saved.',
    };
  }

  private async actOnLogo(
    p: Proposal,
    l: LogoPayload,
    a: Action,
    surface: Surface,
  ): Promise<ActOutcome> {
    const asked = l.organisationId ? undefined : l.near?.[0];
    switch (a.t) {
      case 'yes': {
        if (!asked) return { proposal: p, refused: true };
        const { near: _n, ...rest } = l;
        const has = (await this.d.world.organisations()).find((o) => o._id === asked.id);
        const known = await this.save(
          p,
          {
            payload: {
              ...rest,
              organisationId: asked.id,
              organisation: asked.name,
              stored: storedVersions(has),
            },
          },
          surface,
          `answered: it is ${asked.name}`,
        );
        return (await this.saveUnasked(known, surface)) ?? { proposal: known };
      }
      case 'no': {
        if (!asked) {
          const name = l.organisation ?? l.name;
          return {
            proposal: await this.save(
              p,
              {
                state: 'cancelled',
                error: `Not saved. Send the horizontal one as a file (📎 → File), with "${name} logo" as its caption.`,
              },
              surface,
              'a horizontal version will be sent',
            ),
          };
        }
        const near = (l.near ?? []).slice(1);
        return {
          proposal: await this.save(
            p,
            near.length > 0
              ? { payload: { ...l, near } }
              : { state: 'cancelled', error: noneOfThem(l.name) },
            surface,
            `answered: not ${asked.name}`,
          ),
        };
      }
      case 'save': {
        if (!l.organisationId)
          return { proposal: p, notice: 'Which organisation first.', refused: true };
        return await this.saveLogo(p, { ...l, background: a.background }, surface);
      }
      case 'cancel':
        return await this.cancel(p, surface);
      default:
        return { proposal: p, refused: true };
    }
  }

  private logoView(
    p: Proposal,
    l: LogoPayload,
    text: (t: string, a?: ViewAction[][]) => View,
    cancel: ViewAction,
  ): View {
    const ratio = aspectRatio(l);
    const whose = l.organisation ?? l.name;
    const lettering = l.liveText
      ? [
          "Its lettering is text, not outlines, so it was drawn with the fonts on this Mac and may not be the brand's. Check it on the slide, or send a version with outlined text.",
        ]
      : [];
    const photo = l.sentAsPhoto
      ? [
          'It came as a photo, which Telegram compresses, and a transparent background is lost. As a file (📎 → File) it stays as it is.',
        ]
      : [];
    const said = reconcile(l);
    if (p.state === 'written' && l.background) {
      const b = l.background;
      const slot = LOGO_SLOTS.jointOpening;
      const lacking = l.stored?.[other(b)] === undefined;
      const replaced = l.stored?.[b];
      const correct = correctionOf(l);
      return text(
        [
          [
            `Saved as the logo of ${whose} for ${b} backgrounds${this.where(p, 'written')}. It is theirs, not one event's: every event they co-host uses it, from the next time its deck is built.`,
            b === slot
              ? `On the opening slide it is ${sizeOnSlide(ratio)}: ${fill(ratio)}.`
              : `The opening slide takes the one for ${slot} backgrounds${lacking ? ', which is not stored: it stays blocked until you send it' : ''}.`,
            ...(lacking && b === slot
              ? [
                  `The one for ${other(b)} backgrounds is not stored. No slide needs it now; it is never made from this one.`,
                ]
              : []),
            ...(replaced
              ? [`It replaces the one saved ${replaced.slice(0, 10)}; that file is kept.`]
              : []),
          ].join(' '),
          // Saved on what was written: how it was read, and what could not be checked.
          ...(l.unasked ? [...(said.say ? [said.say] : []), ...lettering, ...photo] : []),
        ].join('\n\n'),
        correct
          ? [
              [
                {
                  label: `No, for ${correct} background`,
                  action: { t: 'save', background: correct },
                },
              ],
            ]
          : [],
      );
    }
    const asked = l.organisationId ? undefined : l.near?.[0];
    if (asked)
      return text(
        `Logo of "${l.name}": no organisation is stored under that name. Is this ${asked.name}?`,
        [
          [
            { label: `Yes, ${asked.name}`, action: { t: 'yes', candidate: 0 } },
            { label: 'No', action: { t: 'no', candidate: 0 } },
          ],
          [cancel],
        ],
      );
    const lines = [
      `Logo of ${whose}, ${String(l.width)} × ${String(l.height)} pixels (${ratio.toFixed(2)} : 1)${l.original ? `, drawn from the ${l.original.endsWith('.pdf') ? 'PDF' : 'SVG'}, which is kept too` : ''}.`,
      ...lettering,
    ];
    const square = isRoughlySquare(ratio);
    // Said in full and not contradicted: a square one asks only about its shape.
    const settled = square && said.save && !l.claim?.bare;
    const order: Background[] = settled ? [said.first] : [said.first, other(said.first)];
    const which = [
      ...(said.say ? [said.say] : settled ? [] : [`You said for a ${said.first} background.`]),
      ...order.flatMap((b) => {
        const at = l.stored?.[b];
        return at
          ? [
              `Saving it for ${b} backgrounds replaces the one saved ${at.slice(0, 10)}; that file is kept.`,
            ]
          : [];
      }),
    ];
    const saves = order.map((b): ViewAction[] => [
      {
        label: `${square ? 'Save this one, for' : 'For'} ${b} background`,
        action: { t: 'save', background: b },
      },
    ]);
    if (square)
      return text(
        [
          ...lines,
          '',
          squareWarning(ratio),
          ...photo.flatMap((x) => ['', x]),
          '',
          ...which,
          '',
          settled
            ? 'Do you have a horizontal version?'
            : 'Do you have a horizontal version? If not, is this one for a light background or a dark background?',
        ].join('\n'),
        [[{ label: 'Yes, I will send it', action: { t: 'no', candidate: 0 } }], ...saves, [cancel]],
      );
    return text(
      [
        ...lines,
        `On the opening slide it is ${sizeOnSlide(ratio)}: ${fill(ratio)}.`,
        ...photo.flatMap((x) => ['', x]),
        '',
        ...which,
        'Is it for a light background or a dark background?',
      ].join('\n'),
      [...saves, [cancel]],
    );
  }

  /**
   * M12: whether a picture's caption makes it a speaker's photo rather than a receipt: it says so, or names a stored
   * speaker, and has no word of a receipt. Decided in code; with no caption a picture is a receipt, as before.
   */
  async isSpeakerPhoto(caption: string): Promise<boolean> {
    if (RECEIPT_WORDS.test(caption)) return false;
    if (/\b(photo of|headshot|portrait|speakers?|speaks?|speaking|talk)\b/i.test(caption))
      return true;
    return (await this.d.world.speakers()).some((s) => verbatimIn(s.name, caption));
  }

  private async byOrigin(origin: Origin): Promise<Proposal | null> {
    if (origin.surface === 'telegram')
      return await this.d.proposals.findByTelegramUpdate(origin.updateId);
    if (origin.surface === 'web') return await this.d.proposals.findByClientId(origin.clientId);
    return null;
  }

  /**
   * Reads a proposal that is still `reading` (the model call) and proposes it. Safe to call from both processes and
   * twice: under a lease per proposal, and a proposal already past `reading` is returned as it is.
   */
  async process(id: string): Promise<Proposal | null> {
    try {
      return await withLock(this.d.lock, `proposal:${id}`, async () => {
        const p = await this.d.proposals.findById(id);
        if (!p || p.state !== 'reading') return p;
        if (p.payload.kind === 'mail' || p.payload.kind === 'logo') return p;
        return p.payload.kind === 'note'
          ? await this.readNote(p)
          : await this.readReceiptProposal(p);
      });
    } catch (err) {
      if (err instanceof ThreadBusyError) return await this.d.proposals.findById(id);
      throw err;
    }
  }

  /** At the start of either process: proposals left `reading` by a crash are read again. */
  async resumeStuck(olderThanMs = 30_000): Promise<number> {
    const cutoff = this.d.now().getTime() - olderThanMs;
    const stuck = (await this.d.proposals.open()).filter(
      (p) => p.state === 'reading' && new Date(p.updatedAt).getTime() < cutoff,
    );
    for (const p of stuck) {
      try {
        await this.process(p._id);
      } catch (err) {
        this.d.log(
          `intake: resuming a proposal failed: ${err instanceof Error ? err.name : 'error'}`,
        );
      }
    }
    return stuck.length;
  }

  /**
   * A proposal left `writing` by a process that died. What it had saved is saved; nobody is left to say the rest, so
   * it is settled as failed, in words, instead of "Writing..." for ever.
   */
  async settleStopped(olderThanMs = STALE_CLAIM_MS): Promise<number> {
    const cutoff = this.d.now().getTime() - olderThanMs;
    const stopped = (await this.d.proposals.open()).filter(
      (p) => p.state === 'writing' && new Date(p.updatedAt).getTime() < cutoff,
    );
    for (const p of stopped) {
      const again =
        p.payload.kind === 'mail'
          ? 'Look at the event on the page before you do it by hand.'
          : `Send the ${p.payload.kind} again: what was saved is shown as already on the record.`;
      try {
        await this.save(
          p,
          {
            state: 'failed',
            error: `I was stopped while saving this, so some of it may not be saved. ${again}`,
          },
          'system',
          'stopped while writing',
        );
      } catch (err) {
        // Settled by the other process, or finished after all.
        if (!(err instanceof VersionConflictError)) throw err;
      }
    }
    return stopped.length;
  }

  private async readNote(p: Proposal): Promise<Proposal> {
    const payload = p.payload as NotePayload;
    let x: NoteIntake;
    try {
      x = payload.extraction
        ? (payload.extraction as NoteIntake)
        : await this.d.extract(payload.text);
    } catch (err) {
      this.d.log(`intake: reading a note failed: ${err instanceof Error ? err.name : 'error'}`);
      return await this.save(
        p,
        {
          state: 'cancelled',
          error:
            'I could not read this note (the model did not give an answer I could check). Nothing is stored from it: send it again later.',
        },
        'system',
        'could not be read',
      );
    }
    const { no_longer: retracted, ...spans } = x;
    const stored = await this.save(
      p,
      { payload: { ...payload, extraction: { ...spans, no_longer: retracted ?? [] } } },
      'system',
    );
    return await this.route(stored, x);
  }

  /** Which event a note is about: matched in code, from the note as written and the model's spans. */
  private async match(text: string, receivedAt: string, x: NoteIntake): Promise<MatchResult> {
    const events = await this.d.world.events();
    const orgs = await this.d.world.organisations();
    const speakers = await this.d.world.speakers();
    const writtenOn = this.localDay(receivedAt);
    const daySpan = x.event_date && verbatimIn(x.event_date, text) ? x.event_date : undefined;
    const day = daySpan ? parseNoteDay(daySpan, writtenOn) : undefined;
    const month = day && !day.ok ? day.month : undefined;
    const today = this.localDay(this.d.now().toISOString());
    const named = (
      kind: 'venue' | 'co-host',
      o: { name: string; aliases?: string[] | undefined },
    ) => [o.name, ...(o.aliases ?? [])].map((name) => ({ kind, name }));
    const matchable: MatchableEvent[] = events.map((e) => ({
      event: e,
      names: [
        ...orgs.filter((o) => o._id === e.venueOrganisationId).flatMap((o) => named('venue', o)),
        ...orgs
          .filter((o) => e.coHostOrganisationIds.includes(o._id))
          .flatMap((o) => named('co-host', o)),
        ...speakers
          .filter(
            (s) =>
              s.perEvent.some((pe) => pe.eventId === e._id) ||
              (e.speakers ?? []).some((t) => t.speakerId === s._id),
          )
          .map((s) => ({ kind: 'speaker' as const, name: s.name })),
      ],
    }));
    // M8: a retracted name counts as a mention ("no longer NORVELA" names February by its venue).
    const spans = [
      x.venue_name,
      x.co_host,
      x.speaker_name,
      ...(x.no_longer ?? []).map((r) => r.name),
    ].filter((s): s is string => s !== null && verbatimIn(s, text));
    return matchEvent(
      {
        note: text,
        ...(day?.ok ? { day: day.value } : {}),
        ...(month !== undefined ? { month } : {}),
        today,
        spans,
        timeZone: this.d.timeZone,
      },
      matchable,
    );
  }

  /** The note's own words name one event: proposed against. Otherwise one event at a time is asked about. */
  private async route(p: Proposal, x: NoteIntake): Promise<Proposal> {
    const payload = p.payload as NotePayload;
    const r = await this.match(payload.text, payload.receivedAt, x);
    if (r.kind === 'one')
      return await this.propose(
        p,
        x,
        await this.d.world.event(r.candidate.eventId),
        'system',
        r.candidate.why,
      );
    const candidates: EventCandidate[] =
      r.kind === 'ask'
        ? r.candidates
        : (await this.upcoming()).map((e, i) => ({
            eventId: e._id,
            title: e.title,
            why: `nothing in your note names an event; ${i === 0 ? 'the next' : 'an'} upcoming event`,
          }));
    return await this.save(
      p,
      {
        state: 'pending',
        payload: { ...payload, candidates, candidateAt: 0, choosingEvent: true },
      },
      'system',
      candidates.length > 0
        ? `asked: is it about ${candidates[0]?.title ?? ''}?`
        : 'asked: a new event?',
    );
  }

  /** Builds the proposal against `event` (or a new event). */
  private async propose(
    p: Proposal,
    x: NoteIntake,
    event: Event | undefined,
    surface: Surface | 'system',
    why?: string,
  ): Promise<Proposal> {
    const payload = p.payload as NotePayload;
    const orgs = await this.d.world.organisations();
    const waiting =
      event && this.d.world.waitingDrafts ? await this.d.world.waitingDrafts(event._id) : undefined;
    const built = buildProposal(payload.text, x, {
      ...(event ? { event } : {}),
      venue: event?.venueOrganisationId
        ? (orgs.find((o) => o._id === event.venueOrganisationId) ?? null)
        : null,
      organisations: orgs,
      speakers: await this.d.world.speakers(),
      timeZone: this.d.timeZone,
      writtenOn: this.localDay(payload.receivedAt),
      ...(waiting ? { waitingDrafts: waiting } : {}),
      ...(payload.photo && payload.photo !== SAVING ? { photo: payload.photo } : {}),
    });
    // Stopped between the note and its picture: said, not lost in silence.
    if (payload.photo === SAVING) built.notes.push('The photo was not saved: send it again.');
    const { matchedBy: _m, ...rest } = payload;
    return await this.save(
      p,
      {
        state: 'pending',
        payload: {
          ...rest,
          fields: built.fields,
          notes: built.notes,
          questions: [...questionsFor(built.fields), ...(built.questions ?? [])],
          choosingEvent: false,
          forNewEvent: !event,
          ...(why ? { matchedBy: why } : {}),
        },
        ...(event ? { eventId: event._id, baseVersion: event.version } : {}),
      },
      surface,
      event
        ? `proposed against ${this.label(event)}${why ? ` (matched by ${why})` : ''}: ${String(built.fields.filter((f) => !f.dropped).length)} field(s)`
        : `proposed for a new event "${payload.newEventTitle ?? ''}"`,
    );
  }

  // ---- a receipt is read ------------------------------------------------------------------------------

  private async readReceiptProposal(p: Proposal): Promise<Proposal> {
    const payload = p.payload as ReceiptPayload;
    const gone = whyGone(payload.file, this.d.root);
    const r: ReceiptRead = gone
      ? { read: 'unread', flags: [gone] }
      : await this.d.readReceipt(resolve(this.d.root, payload.file), {
          sentAsPhoto: payload.sentAs === 'photo',
        });
    const next: ReceiptPayload = {
      ...payload,
      ...(r.read ? { read: r.read } : {}),
      ...(r.reading ? { reading: r.reading } : {}),
      ...(r.row ? { row: r.row } : {}),
      flags: r.flags,
      ...(r.dateChoices && r.dateChoices.length > 0 ? { dateChoices: r.dateChoices } : {}),
      ...(r.textRead ? { textRead: r.textRead } : {}),
    };
    this.d.log(
      `receipt ${p._id}: sent as ${payload.sentAs ?? 'unknown'}${payload.photoSize ? `, ${String(payload.photoSize.width)}x${String(payload.photoSize.height)} px` : ''}; read ${r.textRead ? `${String(r.textRead.lines)} line(s), ${String(r.textRead.chars)} characters` : 'nothing'} (${r.read ?? 'unread'})`,
    );
    if (r.shortPhoto) {
      return await this.save(
        p,
        {
          state: 'cancelled',
          payload: next,
          error: `${shortPhotoMessage(r.shortPhoto.lines)} Nothing is proposed or written.`,
        },
        'system',
        'photo too small to read',
      );
    }
    if (r.read === 'unread') {
      return await this.save(
        p,
        {
          state: 'cancelled',
          payload: next,
          error: `This receipt was not read: ${r.flags.join('; ')}. Nothing is written.${payload.mime.startsWith('image/') ? ` ${CAPTION_HINT}` : ''}`,
        },
        'system',
        'could not be read',
      );
    }
    let read: Proposal;
    try {
      read = await this.save(p, { payload: next }, 'system', `read: ${this.receiptSummary(next)}`);
    } catch (err) {
      // The reading itself would be refused by the store (something in it looks like a bank detail).
      if (err instanceof Error && err.name === 'ZodError')
        return await this.save(
          p,
          {
            state: 'failed',
            error:
              'The reading holds something shaped like a bank detail: not stored. The file stays where it is.',
          },
          'system',
          'reading not stored',
        );
      throw err;
    }
    if (next.dateChoices && next.dateChoices.length > 0)
      return await this.save(read, { state: 'pending' }, 'system', 'asked: which date');
    return await this.matchReceipt(read, 'system');
  }

  private receiptSummary(r: ReceiptPayload): string {
    const row = r.row;
    if (!row) return 'nothing read';
    return [
      row.date ?? 'no date',
      row.merchant ?? 'no merchant',
      row.amountCents !== undefined
        ? `${centsToText(row.amountCents)} ${row.currency ?? ''}`.trim()
        : 'no amount',
    ].join(', ');
  }

  /**
   * Which event a receipt is for: one whose day is the receipt's date is proposed against; otherwise every event that
   * is not cancelled, nearest to the receipt's date (or to today) first, one at a time.
   */
  private async matchReceipt(p: Proposal, surface: Surface | 'system'): Promise<Proposal> {
    const payload = p.payload as ReceiptPayload;
    const date = payload.row?.date;
    const active = (await this.d.world.events()).filter((e) => e.phase !== 'cancelled');
    const sameDay = date ? active.filter((e) => e.date && this.localDay(e.date) === date) : [];
    if (sameDay.length === 1 && sameDay[0]) {
      const e = sameDay[0];
      return await this.save(
        p,
        {
          state: 'pending',
          eventId: e._id,
          baseVersion: e.version,
          payload: {
            ...payload,
            choosingEvent: false,
            matchedBy: `the receipt's date, ${dayMonth(date ?? '')}, is the event's day`,
          },
        },
        surface,
        `proposed against ${this.label(e)} (matched by the receipt's date)`,
      );
    }
    const ref = Date.parse(`${date ?? this.localDay(this.d.now().toISOString())}T12:00:00Z`);
    const candidates = active
      .map((e) => ({
        e,
        d: e.date ? Math.abs(Date.parse(e.date) - ref) : Number.POSITIVE_INFINITY,
      }))
      .sort((a, b) => a.d - b.d)
      .map(({ e }, i) => ({
        eventId: e._id,
        title: e.title,
        why: date
          ? `nothing on the receipt names an event; ${i === 0 ? 'the nearest event to its date' : 'an event near its date'}`
          : `the receipt has no date; ${i === 0 ? 'the nearest event to today' : 'an event near today'}`,
      }));
    return await this.save(
      p,
      {
        state: 'pending',
        payload: { ...payload, candidates, candidateAt: 0, choosingEvent: true },
      },
      surface,
      candidates.length > 0
        ? `asked: is it for ${candidates[0]?.title ?? ''}?`
        : 'no event to put it on',
    );
  }

  // ---- buttons ----------------------------------------------------------------------------------------

  /**
   * One action from either surface, against the version it was shown. Refused, with the proposal as it is now, when
   * the proposal changed since (on the other surface), is settled, or is more than a day old.
   */
  async act(
    id: string,
    action: Action,
    expectedVersion: number,
    surface: Surface,
  ): Promise<ActOutcome> {
    const p = await this.d.proposals.findById(id);
    if (!p) return { proposal: null, notice: 'Unknown note.', refused: true };
    // The one thing a written proposal still takes: a logo's background, when a word was read the wrong way round.
    if (
      p.state === 'written' &&
      p.payload.kind === 'logo' &&
      action.t === 'save' &&
      action.background === correctionOf(p.payload) &&
      p.version === expectedVersion &&
      !this.expired(p)
    ) {
      try {
        const { unasked: _u, ...l } = p.payload;
        return await this.saveLogo(p, { ...l, background: action.background }, surface);
      } catch (err) {
        if (!(err instanceof VersionConflictError)) throw err;
        return {
          proposal: await this.d.proposals.findById(id),
          notice: 'This changed elsewhere: here it is as it is now.',
          refused: true,
        };
      }
    }
    if (p.state === 'written')
      return { proposal: p, notice: `Already written${this.where(p, 'written')}.`, refused: true };
    if (p.state === 'cancelled' || p.state === 'failed')
      return {
        proposal: p,
        notice: p.state === 'failed' ? 'Stopped.' : 'Cancelled.',
        refused: true,
      };
    if (p.state === 'writing') return { proposal: p, notice: 'Being written now.', refused: true };
    if (p.state === 'reading') return { proposal: p, notice: 'Still reading it.', refused: true };
    if (p.version !== expectedVersion)
      return {
        proposal: p,
        notice: 'This changed elsewhere: here it is as it is now.',
        refused: true,
      };
    if (this.expired(p)) {
      const what = p.producer === 'mail' ? 'receipt' : p.producer;

      const cancelled = await this.save(
        p,
        {
          state: 'cancelled',
          error: `This ${what} is more than a day old: nothing written. Send it again.`,
        },
        surface,
        'expired',
      );
      return { proposal: cancelled, notice: 'Expired.', refused: true };
    }
    if (
      p.payload.kind === 'mail' &&
      p.payload.lapsesAfter !== undefined &&
      p.payload.lapsesAfter < this.localDay(this.d.now().toISOString())
    )
      return { proposal: p, notice: 'Lapsed: the event has passed.', refused: true };
    try {
      return p.payload.kind === 'note'
        ? await this.actOnNote(p, p.payload, action, surface)
        : p.payload.kind === 'mail'
          ? await this.actOnMail(p, p.payload, action, surface)
          : p.payload.kind === 'logo'
            ? await this.actOnLogo(p, p.payload, action, surface)
            : await this.actOnReceipt(p, p.payload, action, surface);
    } catch (err) {
      if (err instanceof VersionConflictError)
        return {
          proposal: await this.d.proposals.findById(id),
          notice: 'This changed elsewhere: here it is as it is now.',
          refused: true,
        };
      throw err;
    }
  }

  /** "on the page" / "on Telegram", from the history: where a proposal was settled. */
  private where(p: Proposal, what: string): string {
    const e = [...p.history].reverse().find((h) => h.what.startsWith(what));
    return e && e.surface !== 'system'
      ? e.surface === 'web'
        ? ' on the page'
        : ' on Telegram'
      : '';
  }

  private async cancel(p: Proposal, surface: Surface): Promise<ActOutcome> {
    const c = await this.save(
      p,
      { state: 'cancelled', error: 'Cancelled: nothing written.' },
      surface,
      'cancelled',
    );
    return { proposal: c };
  }

  private async actOnNote(
    p: Proposal,
    n: NotePayload,
    a: Action,
    surface: Surface,
  ): Promise<ActOutcome> {
    const x = (n.extraction ?? {}) as NoteIntake;
    switch (a.t) {
      case 'toggle': {
        const f = n.fields[a.field];
        if (!f || f.dropped) return { proposal: p, refused: true };
        const fields = n.fields.map((g, j) => (j === a.field ? { ...g, confirmed: a.to } : g));
        return {
          proposal: await this.save(
            p,
            { payload: { ...n, fields } },
            surface,
            `${a.to ? 'ticked' : 'unticked'} ${String(a.field + 1)}. ${f.display}`,
          ),
        };
      }
      case 'answer': {
        const q = n.questions?.[a.question];
        const option = q?.options[a.option];
        if (!q || !option) return { proposal: p, refused: true };
        const r = answer(n.fields, n.questions ?? [], a.question, option.value);
        // M8: a held value answered No longer is a retraction, of what it names on this event.
        const held =
          q.kind === 'polarity' && option.value === 'no_longer'
            ? await this.heldNoLonger(p, n, n.fields[q.field], r.fields)
            : undefined;
        const fields = held ? [...r.fields, ...held.fields] : r.fields;
        const questions = held
          ? [
              ...r.questions,
              ...questionsFor(held.fields, r.fields.length),
              ...(held.questions ?? []),
            ]
          : r.questions;
        const notes = held ? held.notes : r.note ? [r.note] : [];
        return {
          proposal: await this.save(
            p,
            { payload: { ...n, fields, questions, notes: [...n.notes, ...notes] } },
            surface,
            `answered "${q.prompt}": ${option.label}`,
          ),
        };
      }
      case 'yes': {
        const c = n.candidates[a.candidate];
        if (!c) return { proposal: p, refused: true };
        if (
          p.eventId === c.eventId &&
          n.questions !== undefined &&
          !n.choosingEvent &&
          !n.forNewEvent
        )
          return { proposal: p };
        const yes = await this.save(p, {}, surface, `yes: about ${c.title}`);
        return {
          proposal: await this.propose(yes, x, await this.d.world.event(c.eventId), surface, c.why),
        };
      }
      case 'no': {
        const c = n.candidates[a.candidate];
        return {
          proposal: await this.save(
            p,
            { payload: { ...n, candidateAt: a.candidate + 1, choosingEvent: true } },
            surface,
            `no: not about ${c?.title ?? 'that event'}`,
          ),
        };
      }
      case 'other': {
        const candidates = (await this.upcoming()).map((e, i) => ({
          eventId: e._id,
          title: e.title,
          why: `${i === 0 ? 'the next' : 'an'} upcoming event`,
        }));
        return {
          proposal: await this.save(
            p,
            { payload: { ...n, candidates, candidateAt: 0, choosingEvent: true } },
            surface,
            'asked for another event',
          ),
        };
      }
      case 'new':
        return {
          proposal: await this.save(
            p,
            {
              state: 'awaiting_title',
              payload: { ...n, titleAskedOn: surface, choosingEvent: false },
            },
            surface,
            'new event: asked for its title',
          ),
        };
      case 'title': {
        if (p.state !== 'awaiting_title') return { proposal: p, refused: true };
        const title = a.title.trim();
        if (title === '') return { proposal: p, notice: 'An empty title.', refused: true };
        if (findBankDetails(title).length > 0)
          return {
            proposal: p,
            notice: 'That title has a bank detail in it: not taken. Send another.',
            refused: true,
          };
        // Now, while another title can still be sent: at Write the event is created before its date is known.
        const same = duplicateOf(await this.d.world.events(), { title }, this.d.timeZone);
        if (same)
          return {
            proposal: p,
            notice: `Not taken: ${describeDuplicate(same, this.d.timeZone)}. Send another title, or cancel and pick that event.`,
            refused: true,
          };
        const titled = await this.save(
          p,
          { payload: { ...n, newEventTitle: title } },
          surface,
          `title typed: "${title}"`,
        );
        return { proposal: await this.propose(titled, x, undefined, surface) };
      }
      case 'write':
        return await this.writeNote(p, n, surface);
      case 'cancel':
        return await this.cancel(p, surface);
      default:
        return { proposal: p, refused: true };
    }
  }

  /**
   * M8: No longer, on a held value. A co-host, a venue or a speaker is retracted from this event as the note's
   * `no_longer` would have been (the organiser's answer stands for the model's report, and for the cue: they said it);
   * a single value is not removed by a note, and the answer says what removes it.
   */
  private async heldNoLonger(
    p: Proposal,
    n: NotePayload,
    main: ProposedField | undefined,
    fields: readonly ProposedField[],
  ): Promise<{ fields: ProposedField[]; notes: string[]; questions?: Question[] }> {
    if (!main) return { fields: [], notes: [] };
    const event = p.eventId && !n.forNewEvent ? await this.d.world.event(p.eventId) : undefined;
    const item = heldAsRetraction(main, clauseAround(n.text, main.span));
    if (!item) return { fields: [], notes: [notRetractable(main, event?._id)] };
    const orgs = await this.d.world.organisations();
    const waiting =
      event && this.d.world.waitingDrafts ? await this.d.world.waitingDrafts(event._id) : undefined;
    const r = retract(
      n.text,
      [item],
      {
        ...(event ? { event } : {}),
        venue: event?.venueOrganisationId
          ? (orgs.find((o) => o._id === event.venueOrganisationId) ?? null)
          : null,
        organisations: orgs,
        speakers: await this.d.world.speakers(),
        timeZone: this.d.timeZone,
        ...(waiting ? { waitingDrafts: waiting } : {}),
      },
      fields,
      { answered: true },
    );
    return { fields: r.fields, notes: r.notes, ...(r.questions ? { questions: r.questions } : {}) };
  }

  private async writeNote(p: Proposal, n: NotePayload, surface: Surface): Promise<ActOutcome> {
    if (!n.fields.some((f) => f.confirmed && !f.dropped))
      return {
        proposal: p,
        notice: 'Nothing confirmed yet: tap the numbers first.',
        refused: true,
      };
    // The claim: one surface wins; the other sees `writing`, then `written`.
    const writing = await this.save(p, { state: 'writing' }, surface, 'Write pressed');
    try {
      const r = await this.d.applyNote({
        _id: p._id,
        eventId: n.forNewEvent ? undefined : p.eventId,
        baseVersion: p.baseVersion,
        surface,
        payload: n,
      });
      const done = await this.save(
        writing,
        {
          state: 'written',
          eventId: r.event._id,
          result: {
            writtenAt: this.d.now().toISOString(),
            eventId: r.event._id,
            versionAfter: r.event.version,
            written: r.written.filter((w) => w.trim() !== ''),
            skipped: r.skipped.filter((w) => w.trim() !== ''),
            ...(r.remarks.length > 0 ? { remarks: r.remarks } : {}),
          },
        },
        surface,
        `written to ${this.label(r.event)}, version ${String(r.event.version)}`,
      );
      this.d.log(`intake: note written, ${String(r.written.length)} change(s)`);
      return { proposal: done, notice: 'Written.' };
    } catch (err) {
      if (err instanceof StaleProposalError)
        return {
          proposal: await this.save(
            writing,
            { state: 'cancelled', error: err.message },
            surface,
            'not written: the record changed',
          ),
          notice: 'Not written.',
        };
      if (err instanceof PartialWriteError) {
        this.d.log(`intake: a note stopped part-way after ${String(err.done.length)} write(s)`);
        return {
          proposal: await this.save(
            writing,
            {
              state: 'failed',
              error: stoppedPartWay(err.cause),
              partial: [...err.done],
            },
            surface,
            'stopped part-way',
          ),
          notice: 'Stopped part-way.',
        };
      }
      const msg = err instanceof Error ? err.message : 'an error';
      return {
        proposal: await this.save(writing, { state: 'pending' }, surface, `not written: ${msg}`),
        ...notSaved(err, msg),
      };
    }
  }

  private async actOnReceipt(
    p: Proposal,
    r: ReceiptPayload,
    a: Action,
    surface: Surface,
  ): Promise<ActOutcome> {
    switch (a.t) {
      case 'date': {
        const day = r.dateChoices?.[a.choice];
        if (!day || !r.row) return { proposal: p, refused: true };
        const chosen = await this.save(
          p,
          { payload: { ...r, row: { ...r.row, date: day }, dateChoices: [] } },
          surface,
          `answered: the date is ${day}`,
        );
        return { proposal: await this.matchReceipt(chosen, surface) };
      }
      case 'yes': {
        const c = r.candidates[a.candidate];
        if (!c) return { proposal: p, refused: true };
        const e = await this.d.world.event(c.eventId);
        return {
          proposal: await this.save(
            p,
            {
              eventId: e._id,
              baseVersion: e.version,
              payload: { ...r, choosingEvent: false, matchedBy: c.why },
            },
            surface,
            `yes: for ${c.title}`,
          ),
        };
      }
      case 'no': {
        const c = r.candidates[a.candidate];
        return {
          proposal: await this.save(
            p,
            { payload: { ...r, candidateAt: a.candidate + 1, choosingEvent: true } },
            surface,
            `no: not for ${c?.title ?? 'that event'}`,
          ),
        };
      }
      case 'other':
        return { proposal: await this.matchReceiptOther(p, r, surface) };
      case 'confirm':
        return {
          proposal: await this.save(
            p,
            { payload: { ...r, confirmed: a.to } },
            surface,
            `${a.to ? 'ticked' : 'unticked'} the line`,
          ),
        };
      case 'write':
        return await this.writeReceiptProposal(p, r, surface);
      case 'cancel':
        return await this.cancel(p, surface);
      default:
        return { proposal: p, refused: true };
    }
  }

  private async matchReceiptOther(
    p: Proposal,
    r: ReceiptPayload,
    surface: Surface,
  ): Promise<Proposal> {
    const asking = await this.save(
      p,
      { payload: { ...r, choosingEvent: true } },
      surface,
      'asked for another event',
    );
    return await this.matchReceipt(asking, surface).then(async (m) => {
      // matchReceipt may propose the same-day event again: Other event always asks.
      const mp = m.payload as ReceiptPayload;
      if (mp.choosingEvent) return m;
      return await this.save(
        m,
        { payload: { ...mp, choosingEvent: true, candidateAt: 0 } },
        'system',
      );
    });
  }

  private async writeReceiptProposal(
    p: Proposal,
    r: ReceiptPayload,
    surface: Surface,
  ): Promise<ActOutcome> {
    if (!r.confirmed)
      return { proposal: p, notice: 'Nothing confirmed yet: tap the line first.', refused: true };
    if (!p.eventId) return { proposal: p, notice: 'Which event first.', refused: true };
    const missing = missingForLine(r.row);
    if (missing.length > 0)
      return {
        proposal: p,
        notice: `Not written: no ${missing.join(', ')} on this receipt. Add it with npm run event -- expense add.`,
        refused: true,
      };
    const event = await this.d.world.event(p.eventId);
    if (event.version !== p.baseVersion) {
      return {
        proposal: await this.save(
          p,
          {
            state: 'cancelled',
            error: new StaleProposalError().message.replace('note', 'receipt'),
          },
          surface,
          'not written: the record changed',
        ),
        notice: 'Not written.',
      };
    }
    if (alreadyRecorded(event, r, this.d.root))
      return { proposal: p, notice: 'Already in the record: not written twice.', refused: true };
    const writing = await this.save(p, { state: 'writing' }, surface, 'Write pressed');
    try {
      const w = await this.d.writeReceipt(p._id, r, event);
      const done = await this.save(
        writing,
        {
          state: 'written',
          payload: { ...r, file: w.path },
          result: {
            writtenAt: this.d.now().toISOString(),
            eventId: w.event._id,
            versionAfter: w.event.version,
            written: [`expense line: ${this.receiptSummary(r)}`],
            skipped: [],
          },
        },
        surface,
        `written to ${this.label(w.event)}, version ${String(w.event.version)}`,
      );
      return { proposal: done, notice: 'Written.' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'an error';
      return {
        proposal: await this.save(writing, { state: 'pending' }, surface, `not written: ${msg}`),
        ...notSaved(err, msg),
      };
    }
  }

  // ---- the view: the same words and buttons on both surfaces ------------------------------------------

  async view(p: Proposal): Promise<View> {
    const base = {
      id: p._id,
      version: p.version,
      producer: p.producer,
      state: p.state,
      settled: isSettled(p),
    };
    const text = (t: string, actions: ViewAction[][] = [], input?: 'title'): View => ({
      ...base,
      text: t,
      actions,
      ...(input ? { input } : {}),
    });
    const cancel: ViewAction = { label: 'Cancel', action: { t: 'cancel' } };
    switch (p.state) {
      case 'reading':
        return text(
          p.producer === 'note'
            ? 'Reading your note…'
            : p.producer === 'mail'
              ? 'Reading your mail…'
              : 'Reading the receipt…',
        );
      case 'writing':
        return text('Writing…');
      case 'cancelled':
        return text(p.error ?? 'Cancelled: nothing written.');
      case 'failed':
        return text(
          [
            p.error ?? 'Stopped.',
            ...(p.partial && p.partial.length > 0
              ? [
                  '',
                  'Already written, and left as it is (there is no transaction on this database):',
                  ...p.partial.map((d) => `- ${d}`),
                  '',
                  'Organisations and speakers no event refers to are listed by: npm run events -- unreferenced',
                ]
              : []),
          ].join('\n'),
        );
      case 'written': {
        if (p.payload.kind === 'logo') return this.logoView(p, p.payload, text, cancel);
        const r = p.result;
        const label = r ? this.label(await this.d.world.event(r.eventId)) : '?';
        return text(
          [
            `Written to ${label}${this.where(p, 'written')}:`,
            ...(r?.written ?? []).map((w) => `- ${w}`),
            ...(r && r.skipped.length > 0
              ? ['', 'Not written:', ...r.skipped.map((s) => `- ${s}`)]
              : []),
            ...(r?.remarks ?? []).flatMap((x) => ['', x]),
          ].join('\n'),
        );
      }
      case 'awaiting_title':
        return text(TITLE_PROMPT, [[cancel]], 'title');
      default:
        break;
    }
    // pending
    if (p.payload.kind === 'mail') return await this.mailView(p, p.payload, text);
    if (p.payload.kind === 'logo') return this.logoView(p, p.payload, text, cancel);
    if (p.payload.choosingEvent) return await this.askEventView(p, text, cancel);
    if (p.payload.kind === 'note') {
      const n = p.payload;
      const qi = nextQuestion(n.fields, n.questions ?? []);
      const q = qi === undefined ? undefined : n.questions?.[qi];
      const head = await this.head(p);
      if (qi !== undefined && q)
        return text(`${head}\n\n${q.prompt}`, [
          q.options.map((o, oi) => ({
            label: o.label,
            action: { t: 'answer', question: qi, option: oi },
          })),
          [cancel],
        ]);
      return text(`${head}\n\n${renderFields(n)}`, noteKeyboard(n));
    }
    const r = p.payload;
    if (r.dateChoices && r.dateChoices.length > 0) {
      const printed = r.reading?.date ?? '';
      return text(
        `Receipt: ${this.receiptSummary(r)}\n\nThe printed date "${printed}" reads more than one way. Which is it?`,
        [
          r.dateChoices.map((d, i) => ({
            label: dayMonth(d) + ` ${d.slice(0, 4)}`,
            action: { t: 'date', choice: i },
          })),
          [cancel],
        ],
      );
    }
    return text(`${await this.head(p)}\n\n${renderReceipt(r)}`, receiptKeyboard(r));
  }

  private async askEventView(
    p: Proposal,
    text: (t: string, a?: ViewAction[][]) => View,
    cancel: ViewAction,
  ): Promise<View> {
    const payload = p.payload;
    if (payload.kind === 'mail' || payload.kind === 'logo') return text('');
    const at = payload.candidateAt ?? 0;
    const c = payload.candidates[at];
    const isNote = payload.kind === 'note';
    const what = isNote ? 'note about' : 'receipt for';
    const lead = isNote ? '' : `Receipt: ${this.receiptSummary(payload)}\n\n`;
    if (!c)
      return isNote
        ? text('No stored event, then. Is this a new event?', [
            [{ label: 'New event', action: { t: 'new' } }, cancel],
          ])
        : text(
            `${lead}No other event to put it on. Create the event first, then send the receipt again.`,
            [[cancel]],
          );
    const e = await this.d.world.event(c.eventId);
    return text(`${lead}Is this ${what} ${this.label(e)}?\n(${c.why})`, [
      [
        { label: 'Yes', action: { t: 'yes', candidate: at } },
        { label: 'No', action: { t: 'no', candidate: at } },
      ],
      isNote ? [{ label: 'New event', action: { t: 'new' } }, cancel] : [cancel],
    ]);
  }

  private async head(p: Proposal): Promise<string> {
    const why = p.payload.kind === 'logo' ? undefined : p.payload.matchedBy;
    if (p.eventId && !(p.payload.kind === 'note' && p.payload.forNewEvent))
      return `Event: ${this.label(await this.d.world.event(p.eventId))}${why ? `\nMatched by ${why}.` : ''}`;
    const title = p.payload.kind === 'note' ? (p.payload.newEventTitle ?? '') : '';
    return `New event: "${title}" (published as the Luma name)`;
  }

  // ---- M9: mail -----------------------------------------------------------------------------------------

  /** The open mail proposal of an event, if there is one: at most one, the daily pass holds a lock. */
  async openMailFor(eventId: string): Promise<Proposal | null> {
    return (
      (await this.d.proposals.open()).find(
        (p) => p.producer === 'mail' && p.eventId === eventId && p.state === 'pending',
      ) ?? null
    );
  }

  /**
   * Offers items from the mail pass on the event's one open mail proposal, or a new one. Appended items get their own
   * questions; `announcedAtVersion` tells Telegram to send the proposal again (once) instead of only editing it.
   */
  async offerMail(event: Event, items: MailItem[], lapsesAfter?: string): Promise<Proposal | null> {
    if (items.length === 0) return null;
    const what = `${String(items.length)} thing(s) from your mail: ${items.map((i) => i.display).join('; ')}`;
    const open = await this.openMailFor(event._id);
    if (open && open.payload.kind === 'mail') {
      const m = open.payload;
      const next: MailPayload = {
        ...m,
        items: [...m.items, ...items],
        questions: [...(m.questions ?? []), ...questionsForAppended(items, m.items.length)],
        announcedAtVersion: open.version + 1,
        ...(lapsesAfter ? { lapsesAfter } : {}),
      };
      return await this.save(open, { payload: next }, 'system', `added ${what}`);
    }
    const inserted = await this.d.proposals.insert({
      producer: 'mail',
      state: 'pending',
      eventId: event._id,
      origin: { surface: 'mail', eventId: event._id },
      payload: {
        kind: 'mail',
        receivedAt: this.d.now().toISOString(),
        items,
        questions: questionsForAppended(items, 0),
        notes: [],
        announcedAtVersion: 1,
        ...(lapsesAfter ? { lapsesAfter } : {}),
      },
      history: [this.entry('system', `proposed against ${this.label(event)}: ${what}`)],
    });
    return inserted;
  }

  /**
   * The sweep's change to an open mail proposal: items re-based or closed. A proposal left with no live item is
   * settled (`cancelled`, with why), and its buttons go on both surfaces.
   */
  async reviseMail(p: Proposal, items: MailItem[], why: string): Promise<Proposal> {
    if (p.payload.kind !== 'mail') return p;
    const next: MailPayload = { ...p.payload, items };
    const settled = !items.some(isLive);
    return await this.save(
      p,
      {
        payload: next,
        ...(settled
          ? {
              state: 'cancelled' as const,
              error: `Nothing left to confirm from your mail: ${why}. Nothing was written.`,
            }
          : {}),
      },
      'system',
      why,
    );
  }

  private async actOnMail(
    p: Proposal,
    m: MailPayload,
    a: Action,
    surface: Surface,
  ): Promise<ActOutcome> {
    switch (a.t) {
      case 'toggle': {
        const item = m.items[a.field];
        if (!item || !isLive(item)) return { proposal: p, refused: true };
        const items = m.items.map((g, j) => (j === a.field ? { ...g, confirmed: a.to } : g));
        return {
          proposal: await this.save(
            p,
            { payload: { ...m, items } },
            surface,
            `${a.to ? 'ticked' : 'unticked'} ${String(a.field + 1)}. ${item.display}`,
          ),
        };
      }
      case 'answer': {
        const q = m.questions?.[a.question];
        const option = q?.options[a.option];
        if (!q || !option) return { proposal: p, refused: true };
        const r = answer(m.items, m.questions ?? [], a.question, option.value);
        const note = r.note?.replace('a note cannot retract', 'mail cannot retract');
        return {
          proposal: await this.save(
            p,
            {
              payload: {
                ...m,
                // answer() keeps every property of an item it changes: they stay mail items.
                items: r.fields as MailItem[],
                questions: r.questions,
                ...(note ? { notes: [...m.notes, note] } : {}),
              },
            },
            surface,
            `answered "${q.prompt}": ${option.label}`,
          ),
        };
      }
      case 'write':
        return await this.writeMail(p, m, surface);
      default:
        return { proposal: p, refused: true };
    }
  }

  /**
   * Write: the ticked items are written, each against what the record held when it was proposed (its basis), not
   * against the whole event's version; an item whose field changed since is not written and closes as superseded. Every
   * other live item is DECLINED, and its fact is never offered again.
   */
  private async writeMail(p: Proposal, m: MailPayload, surface: Surface): Promise<ActOutcome> {
    if (!p.eventId) return { proposal: p, refused: true };
    if (nextQuestion(m.items, m.questions ?? []) !== undefined)
      return { proposal: p, notice: 'Answer the question first.', refused: true };
    const split = splitForWrite(m);
    if (split.conflict) return { proposal: p, notice: split.conflict, refused: true };
    const event = await this.d.world.event(p.eventId);
    const wants = await this.d.world.wants(event);
    const currentOf = (i: MailItem): string | undefined =>
      wants.find(
        (w) =>
          w.key === i.key &&
          (w.subjectId ?? undefined) ===
            (i.key.startsWith('talk') || i.key === 'speakerConfirmed'
              ? i.refId?.toLowerCase()
              : undefined),
      )?.current;
    const moved = split.write.filter(
      (i) => i.key !== 'speakerConfirmed' && i.key !== 'venue' && currentOf(i) !== i.basis.value,
    );
    const write = split.write.filter((i) => !moved.includes(i));
    const writing = await this.save(p, { state: 'writing' }, surface, 'Write pressed');
    try {
      const r =
        write.length > 0
          ? await this.d.applyMail({ proposalId: p._id, eventId: p.eventId, surface, items: write })
          : { event, written: [], skipped: [] };
      const items: MailItem[] = m.items.map((i) =>
        moved.includes(i)
          ? {
              ...i,
              closed: 'superseded',
              closedWhy: `the record changed since: now ${currentOf(i) ?? '(empty)'}`,
            }
          : i,
      );
      await this.d.settleMailFacts([
        ...write.map((i) => ({ factId: i.factId, state: 'written' as const, proposalId: p._id })),
        ...split.decline.map((i) => ({
          factId: i.factId,
          state: 'declined' as const,
          proposalId: p._id,
        })),
        ...moved.map((i) => ({
          factId: i.factId,
          state: 'superseded' as const,
          proposalId: p._id,
          why: 'the record changed before Write',
        })),
      ]);
      const done = await this.save(
        writing,
        {
          state: 'written',
          payload: { ...m, items },
          result: {
            writtenAt: this.d.now().toISOString(),
            eventId: r.event._id,
            versionAfter: r.event.version,
            written: r.written.filter((w) => w.trim() !== ''),
            skipped: [
              ...r.skipped.filter((w) => w.trim() !== ''),
              ...split.decline.map((i) => `declined: ${i.display} (not offered again)`),
              ...moved.map((i) => `not written, the record changed since: ${i.display}`),
            ],
          },
        },
        surface,
        `written to ${this.label(r.event)}, version ${String(r.event.version)}; declined ${String(split.decline.length)}`,
      );
      return {
        proposal: done,
        notice: write.length > 0 ? 'Written.' : 'Declined.',
      };
    } catch (err) {
      if (err instanceof PartialWriteError)
        return {
          proposal: await this.save(
            writing,
            {
              state: 'failed',
              error: stoppedPartWay(err.cause),
              partial: [...err.done],
            },
            surface,
            'stopped part-way',
          ),
          notice: 'Stopped part-way.',
        };
      const msg = err instanceof Error ? err.message : 'an error';
      return {
        proposal: await this.save(writing, { state: 'pending' }, surface, `not written: ${msg}`),
        ...notSaved(err, msg),
      };
    }
  }

  private async mailView(
    p: Proposal,
    m: MailPayload,
    text: (t: string, a?: ViewAction[][]) => View,
  ): Promise<View> {
    const label = p.eventId ? this.label(await this.d.world.event(p.eventId)) : '?';
    const head = mailHeadline(label, m);
    const qi = nextQuestion(m.items, m.questions ?? []);
    const q = qi === undefined ? undefined : m.questions?.[qi];
    if (qi !== undefined && q) {
      const item = m.items[q.field];
      const who = item?.sources[0];
      return text(
        `${head}

${String(q.field + 1)}. ${item?.display ?? ''}${
          who
            ? `
   ${who.from.display}: «${who.sentence}»`
            : ''
        }

${q.prompt.replace('Your note says', 'The mail says')}`,
        [
          q.options.map((o, oi) => ({
            label: o.label,
            action: { t: 'answer', question: qi, option: oi },
          })),
        ],
      );
    }
    const toggles: ViewAction[] = m.items.flatMap((i, n) =>
      isLive(i)
        ? [
            {
              label: `${i.confirmed ? '✓' : '☐'} ${String(n + 1)}`,
              action: { t: 'toggle', field: n, to: !i.confirmed },
            },
          ]
        : [],
    );
    const rows: ViewAction[][] = [];
    for (let i = 0; i < toggles.length; i += 4) rows.push(toggles.slice(i, i + 4));
    if (liveItems(m).length > 0) rows.push([{ label: writeLabel(m), action: { t: 'write' } }]);
    return text(
      `${head}

${renderMailItems(m)}`,
      rows,
    );
  }

  // ---- dry: what the bot would show, storing nothing ---------------------------------------------------

  async preview(text: string, at: Date): Promise<string> {
    if (findBankDetails(text).length > 0) return 'A note with a bank detail: not stored, not read.';
    const x = await this.d.extract(text);
    const receivedAt = at.toISOString();
    const spans = Object.entries(x).flatMap(([k, v]) =>
      typeof v === 'string' ? [`  ${k}: "${v}"`] : [],
    );
    for (const r of x.no_longer ?? [])
      spans.push(`  no_longer: ${r.field} "${r.name}", in "${r.words}"`);
    const lines = ["The model's spans:", ...(spans.length > 0 ? spans : ['  (none)']), ''];
    const r = await this.match(text, receivedAt, x);
    let event: Event;
    if (r.kind === 'one') {
      event = await this.d.world.event(r.candidate.eventId);
      lines.push(`Event: ${this.label(event)}`, `Matched by ${r.candidate.why}: no question.`);
    } else {
      const first =
        r.kind === 'ask'
          ? r.candidates[0]
          : (await this.upcoming()).map((e) => ({
              eventId: e._id,
              title: e.title,
              why: 'nothing in your note names an event; the next upcoming event',
            }))[0];
      if (!first) return [...lines, 'No stored event: the bot would offer New event.'].join('\n');
      event = await this.d.world.event(first.eventId);
      lines.push(
        `Question 1: Is this note about ${this.label(event)}? (${first.why}) [Yes] [No]`,
        'Below, as if you tapped Yes.',
      );
    }
    const orgs = await this.d.world.organisations();
    const waiting = this.d.world.waitingDrafts
      ? await this.d.world.waitingDrafts(event._id)
      : undefined;
    const p = buildProposal(text, x, {
      event,
      venue: orgs.find((o) => o._id === event.venueOrganisationId) ?? null,
      organisations: orgs,
      speakers: await this.d.world.speakers(),
      timeZone: this.d.timeZone,
      writtenOn: this.localDay(receivedAt),
      ...(waiting ? { waitingDrafts: waiting } : {}),
    });
    const qs = [...questionsFor(p.fields), ...(p.questions ?? [])];
    lines.push(
      '',
      qs.length === 0
        ? 'No further question: the note holds the rest.'
        : 'Then, one at a time (a kind is asked only after "Yes, add it"):',
      ...qs.map((q) => `  - ${q.prompt} ${q.options.map((o) => `[${o.label}]`).join(' ')}`),
      '',
      renderFields({ fields: p.fields, notes: p.notes }),
    );
    return lines.join('\n');
  }
}

// ---- rendering --------------------------------------------------------------------------------------

/** Each field beside the words it came from, numbered for its button. */
export function renderFields(n: Pick<NotePayload, 'fields' | 'notes'>): string {
  const out: string[] = [];
  n.fields.forEach((f: ProposedField, i) => {
    if (f.dropped) return;
    out.push(`${String(i + 1)}. ${f.confirmed ? '✓' : '☐'} ${f.display}`);
    out.push(`   from your words: "${f.span}"`);
    if (f.replaces)
      out.push(`   ${f.key === 'speakerDeclined' ? 'was' : 'replaces'}: ${f.replaces}`);
    for (const c of f.consequences ?? []) out.push(`   ${c}`);
  });
  const live = n.fields.filter((f) => !f.dropped);
  const after = coHostsAfter(n.fields);
  if (after) out.push(after);
  if (live.length === 0) out.push(nothingToWrite(n));
  if (n.notes.length > 0) out.push('', ...n.notes);
  if (live.length > 0)
    out.push('', 'Tap a number to confirm it, then Write. Nothing is written until then.');
  return out.join('\n');
}

/** Why there is nothing to tick: something was found and not taken, it is all stored already, or nothing was found. */
function nothingToWrite(n: Pick<NotePayload, 'fields' | 'notes'>): string {
  if (n.fields.length > 0) return 'Nothing left in this note to write.';
  if (n.notes.some((l) => / not taken\b/.test(l)))
    return 'I found something in this note but could not use it, so there is nothing to write:';
  if (n.notes.length > 0 && n.notes.every((l) => l.startsWith('Already on the record')))
    return 'Nothing new in this note:';
  return 'Nothing in this note to write.';
}

export function noteKeyboard(n: NotePayload): ViewAction[][] {
  const toggles: ViewAction[] = n.fields.flatMap((f, i) =>
    f.dropped
      ? []
      : [
          {
            label: `${f.confirmed ? '✓' : '☐'} ${String(i + 1)}`,
            action: { t: 'toggle', field: i, to: !f.confirmed },
          },
        ],
  );
  const rows: ViewAction[][] = [];
  for (let i = 0; i < toggles.length; i += 4) rows.push(toggles.slice(i, i + 4));
  rows.push([
    ...(toggles.length > 0 ? [{ label: 'Write', action: { t: 'write' } } as ViewAction] : []),
    { label: 'Other event', action: { t: 'other' } },
    { label: 'Cancel', action: { t: 'cancel' } },
  ]);
  return rows;
}

/** The one line a receipt proposes, as the expense list shows a line. */
export function renderReceipt(r: ReceiptPayload): string {
  const row = r.row;
  const out: string[] = [];
  if (!row) return 'Nothing was read from it.';
  out.push(
    `1. ${r.confirmed ? '✓' : '☐'} ${row.date ?? '(no date)'}  ${row.merchant ?? '(no merchant)'}  ${row.amountCents !== undefined ? centsToText(row.amountCents) : '(no amount)'} ${row.currency ?? ''}`.trimEnd(),
  );
  if (row.printedMerchant && row.printedMerchant !== row.merchant)
    out.push(`   issued by ${row.printedMerchant}`);
  out.push(`   description: ${row.description ?? '(none proposed)'}`);
  out.push(`   category: ${row.category ?? '(none)'} (${row.categoryRule})`);
  if (r.reading?.total) out.push(`   printed total: ${r.reading.total}`);
  for (const f of [...r.flags, ...row.flags]) out.push(`   ! ${f}`);
  out.push('', 'Tap 1 to confirm it, then Write. Nothing is written until then.');
  return out.join('\n');
}

export function receiptKeyboard(r: ReceiptPayload): ViewAction[][] {
  return [
    [{ label: `${r.confirmed ? '✓' : '☐'} 1`, action: { t: 'confirm', to: !r.confirmed } }],
    [
      { label: 'Write', action: { t: 'write' } },
      { label: 'Other event', action: { t: 'other' } },
      { label: 'Cancel', action: { t: 'cancel' } },
    ],
  ];
}

/** A Write that saved nothing and can be pressed again, in words for a phone. */
function notSaved(err: unknown, msg: string): Pick<ActOutcome, 'notice' | 'tell'> {
  if (err instanceof WriteUnderWayError)
    return {
      notice: 'Not saved yet. Try again in a minute.',
      tell:
        `Something was being written to this ${err.entity} a moment ago, so nothing from this was saved. ` +
        'Nothing is broken, and your ticks are kept: wait a minute, then press Write again.',
    };
  if (err instanceof VersionConflictError)
    return {
      notice: 'Not saved: the record was changing.',
      tell: 'The record was being changed at the same moment, so nothing from this was saved. Your ticks are kept: press Write again.',
    };
  return { notice: `Not written: ${msg}` };
}

function stoppedPartWay(cause: unknown): string {
  if (cause instanceof WriteUnderWayError)
    return (
      `Saved only in part: something else was being written to this ${cause.entity} a moment ago. ` +
      'Wait a minute, then send this again: what is already saved is not saved twice.'
    );
  return `Stopped part-way: ${cause instanceof Error ? cause.message : 'an error'}`;
}
