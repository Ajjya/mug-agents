import { z } from 'zod';
import { findBankDetails } from '../privacy/bank-details.js';
import { documentShape, entityId, isoDate, nonEmpty } from './common.js';
import { EXPENSE_CATEGORIES, IsoDaySchema, ReceiptLineSchema } from './event.schema.js';
import { LogoFileSchema } from './organisation.schema.js';
import { MailItemSchema } from './mail.schema.js';
import { EventCandidateSchema, ProposedFieldSchema, QuestionSchema } from './telegram.schema.js';

/**
 * M7: the proposal queue. One document per thing proposed for the record, whatever produced it (a note, a receipt;
 * mail later) and whichever surface it arrived on (Telegram, the page). Pending state lives here and nowhere else, so
 * a note sent from the phone can be confirmed on the laptop, and the reverse, whether or not the bot is running.
 *
 * The envelope is the same for every producer: state, the event and its version, where it came from, what happened to
 * it (history), what was written. The payload is the producer's own. `version` (the repository's optimistic lock) is
 * the revision both surfaces render from and send back with every action: an action on an older one is refused.
 *
 * No string here may hold a bank detail: the guard cannot tell the organiser's from a merchant's, and nothing that
 * looks like one is ever stored. Raw receipt text is therefore never stored, only what was read from it.
 */

const noBankDetail = (v: string): boolean => findBankDetails(v).length === 0;
const text = nonEmpty.refine(noBankDetail, 'a bank detail is never stored');

export const PROPOSAL_STATES = [
  /** Arrived; the model is reading it. */
  'reading',
  /** Proposed: asking which event, asking a question, or waiting for ticks and Write. */
  'pending',
  /** No event matched and New event was chosen: waiting for the title. */
  'awaiting_title',
  /** Write was pressed on one surface: no other may write it. */
  'writing',
  'written',
  'cancelled',
  /** It could not be read, or it stopped part-way: `error` says what happened, and what was written already. */
  'failed',
] as const;
export type ProposalState = (typeof PROPOSAL_STATES)[number];

export const SURFACES = ['telegram', 'web'] as const;
export type Surface = (typeof SURFACES)[number];

export const PRODUCERS = ['note', 'receipt', 'mail', 'logo'] as const;
export type Producer = (typeof PRODUCERS)[number];

export const OriginSchema = z.discriminatedUnion('surface', [
  z
    .object({
      surface: z.literal('telegram'),
      updateId: z.number().int().nonnegative(),
      chatId: z.number().int(),
      messageId: z.number().int().nonnegative(),
    })
    .strict(),
  /** `clientId`: the page's own id for one submission, so a double submit is one proposal. */
  z.object({ surface: z.literal('web'), clientId: z.string().min(8).max(64) }).strict(),
  /** A proposal copied from M6's telegram_notes by the migration. */
  z.object({ surface: z.literal('migrated'), noteId: entityId }).strict(),
  /** M9: the daily mail pass, for one event. At most one open per event (the pass holds a lock). */
  z.object({ surface: z.literal('mail'), eventId: entityId }).strict(),
]);
export type Origin = z.infer<typeof OriginSchema>;

export const HistoryEntrySchema = z
  .object({
    at: isoDate,
    surface: z.enum([...SURFACES, 'system']),
    /** What happened, in words for the feed: "proposed against …", "ticked 2", "answered: 18:30", "written". */
    what: text,
  })
  .strict();
export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;

// ---- payloads ----------------------------------------------------------------------------------

export const NotePayloadSchema = z
  .object({
    kind: z.literal('note'),
    /** The note as written. Never one carrying a bank detail. */
    text,
    receivedAt: isoDate,
    /** M12: a picture sent with the note (its caption): a speaker's photo. Repository-relative, waiting for Write. */
    photo: text.optional(),
    candidates: z.array(EventCandidateSchema),
    candidateAt: z.number().int().nonnegative().optional(),
    newEventTitle: text.optional(),
    /**
     * The model's spans, kept so choosing another event re-proposes without a second call. M8: `no_longer` is a list of
     * retractions, each a field, a name and the words that say so.
     */
    extraction: z
      .record(
        z.string(),
        z.union([
          z.string().nullable(),
          z.array(z.object({ field: z.string(), name: z.string(), words: z.string() }).strict()),
        ]),
      )
      .optional(),
    fields: z.array(ProposedFieldSchema),
    questions: z.array(QuestionSchema).optional(),
    notes: z.array(text),
    /** Asking which event it is about (one candidate at a time), rather than showing the fields. */
    choosingEvent: z.boolean().optional(),
    /** Why the event was matched, in words, when the note's own words named it. */
    matchedBy: text.optional(),
    /** The proposal is for a new event (its title typed), not for `eventId`, even if one was shown before. */
    forNewEvent: z.boolean().optional(),
    /** Where New event asked for the title: on Telegram the next message is the title only when it was asked there. */
    titleAskedOn: z.enum(SURFACES).optional(),
  })
  .strict();
export type NotePayload = z.infer<typeof NotePayloadSchema>;

/** What the model read off a receipt, as printed. The receipt's own text is not kept. */
export const ReceiptReadingSchema = z
  .object({
    merchant: text.optional(),
    date: text.optional(),
    total: text.optional(),
    currency: text.optional(),
    lines: z.array(ReceiptLineSchema),
  })
  .strict();

/** The one expense line a receipt proposes: the draft row of `event receipts`. */
export const ReceiptRowSchema = z
  .object({
    date: IsoDaySchema.optional(),
    merchant: text.optional(),
    printedMerchant: text.optional(),
    merchantRule: z.string().optional(),
    description: text.optional(),
    category: z.enum(EXPENSE_CATEGORIES).optional(),
    categoryRule: z.string(),
    currency: z.string().optional(),
    amountCents: z.number().int().positive().optional(),
    reimbursable: z.boolean(),
    lines: z.array(ReceiptLineSchema),
    flags: z.array(z.string()),
  })
  .strict();
export type ReceiptRow = z.infer<typeof ReceiptRowSchema>;

export const RECEIPT_MIMES = ['application/pdf', 'image/jpeg', 'image/png', 'image/heic'] as const;
export type ReceiptMime = (typeof RECEIPT_MIMES)[number];

export const ReceiptPayloadSchema = z
  .object({
    kind: z.literal('receipt'),
    receivedAt: isoDate,
    mime: z.enum(RECEIPT_MIMES),
    /** Where the file is, repository-relative: under private/events/_inbox/ until the event is known, then its own. */
    file: text,
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    /** The name it arrived with, if any, for the organiser. */
    originalName: text.optional(),
    /** How it arrived: a Telegram photo is shrunk by Telegram; a file is the original. */
    sentAs: z.enum(['photo', 'file']).optional(),
    /** A Telegram photo: the size of the largest version Telegram gave the bot, in pixels. */
    photoSize: z
      .object({ width: z.number().int().positive(), height: z.number().int().positive() })
      .strict()
      .optional(),
    /** How much the text read gave back: lines that hold text, and characters. Counts only, never the text. */
    textRead: z
      .object({ lines: z.number().int().nonnegative(), chars: z.number().int().nonnegative() })
      .strict()
      .optional(),
    read: z.enum(['text_layer', 'ocr', 'unread']).optional(),
    reading: ReceiptReadingSchema.optional(),
    row: ReceiptRowSchema.optional(),
    /** About the whole receipt: unreadable, OCR, already in the record. */
    flags: z.array(z.string()),
    /** A printed date that reads two ways: the readings, until one is chosen. */
    dateChoices: z.array(IsoDaySchema).optional(),
    candidates: z.array(EventCandidateSchema),
    candidateAt: z.number().int().nonnegative().optional(),
    choosingEvent: z.boolean().optional(),
    matchedBy: text.optional(),
    /** The organiser ticked it: Write writes it. */
    confirmed: z.boolean(),
  })
  .strict();
export type ReceiptPayload = z.infer<typeof ReceiptPayloadSchema>;

/**
 * M9: what the mail pass proposes for ONE event: facts from linked mail that a consumer waits on, each with who said
 * it. Unticked on Write means declined, and remembered on the fact. It lapses with its event, never after a day.
 */
export const MailPayloadSchema = z
  .object({
    kind: z.literal('mail'),
    /** When the proposal was first made. */
    receivedAt: isoDate,
    items: z.array(MailItemSchema),
    questions: z.array(QuestionSchema).optional(),
    notes: z.array(text),
    /** The version at which the last run added items: Telegram sends the proposal again (once) from there. */
    announcedAtVersion: z.number().int().positive().optional(),
    /** The event's local day: the proposal lapses after it. */
    lapsesAfter: IsoDaySchema.optional(),
    /** Unused by mail; present so the envelope's event questions read the same on every payload. */
    choosingEvent: z.literal(false).optional(),
    matchedBy: text.optional(),
  })
  .strict();
export type MailPayload = z.infer<typeof MailPayloadSchema>;

/** M12: an organisation's logo, sent with its name as the caption. Not about an event. */
export const LogoPayloadSchema = z
  .object({
    kind: z.literal('logo'),
    receivedAt: isoDate,
    caption: text,
    /** The organisation as the caption names it. */
    name: text,
    /** Repository-relative, waiting for Save: what goes on the slide. */
    file: text,
    /** The SVG or PDF `file` was drawn from, kept as it came. */
    original: text.optional(),
    /** Width and height are of `file`. */
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    /** Sent as a photo, which Telegram recompresses. */
    sentAsPhoto: z.boolean().optional(),
    /** Known from the caption, or from the answer. */
    organisationId: entityId.optional(),
    organisation: text.optional(),
    /** The stored ones to ask about, closest first; the ones answered No are gone. */
    near: z.array(z.object({ id: entityId, name: text }).strict()).optional(),
    /** Measured on `file`: 0 is black, 1 is white. Absent when it could not be. */
    luminance: z.number().min(0).max(1).optional(),
    /** It has no transparency, so its background was measured with it. */
    opaque: z.boolean().optional(),
    /** The SVG has text set in a font, drawn with this machine's. */
    liveText: z.boolean().optional(),
    /** The background the caption, or the file's name, says it is for. */
    claim: z
      .object({
        background: z.enum(['light', 'dark']),
        from: z.enum(['caption', 'filename']),
        words: text,
        bare: z.boolean(),
      })
      .strict()
      .optional(),
    /** The background this version is saved for: the organiser's answer, or a claim nothing speaks against. */
    background: z.enum(['light', 'dark']).optional(),
    /** Saved on the claim, without asking. */
    unasked: z.boolean().optional(),
    /** What Save put on the organisation, and what was there before: a correction takes the one off, puts the other back. */
    saved: z.object({ path: text, before: LogoFileSchema.optional() }).strict().optional(),
    /** When the versions the organisation already has were saved. */
    stored: z.object({ light: isoDate.optional(), dark: isoDate.optional() }).strict().optional(),
  })
  .strict();
export type LogoPayload = z.infer<typeof LogoPayloadSchema>;

export const PayloadSchema = z.discriminatedUnion('kind', [
  NotePayloadSchema,
  ReceiptPayloadSchema,
  MailPayloadSchema,
  LogoPayloadSchema,
]);
export type Payload = z.infer<typeof PayloadSchema>;

export const ResultSchema = z
  .object({
    writtenAt: isoDate,
    eventId: entityId,
    /** The event's version after the write: the record version this proposal produced. */
    versionAfter: z.number().int().positive(),
    written: z.array(text),
    skipped: z.array(text),
    /** What is still to do after it: said in the same reply. */
    remarks: z.array(text).optional(),
  })
  .strict();

const proposalShape = {
  producer: z.enum(PRODUCERS),
  state: z.enum(PROPOSAL_STATES),
  eventId: entityId.optional(),
  /** The event's version when the proposal was made: a Write against a later one is refused. */
  baseVersion: z.number().int().positive().optional(),
  origin: OriginSchema,
  payload: PayloadSchema,
  history: z.array(HistoryEntrySchema),
  result: ResultSchema.optional(),
  /** Why it failed or was cancelled, in words; with the writes already made when it stopped part-way. */
  error: text.optional(),
  partial: z.array(text).optional(),
};

export const ProposalInputSchema = z.object(proposalShape).strict();
export const ProposalSchema = ProposalInputSchema.extend(documentShape);
export const ProposalPatchSchema = ProposalInputSchema.omit({
  origin: true,
  producer: true,
}).partial();
export type ProposalInput = z.infer<typeof ProposalInputSchema>;
export type Proposal = z.infer<typeof ProposalSchema>;
export type ProposalPatch = z.infer<typeof ProposalPatchSchema>;

/** A proposal's buttons work for a day; after that, it is sent again. */
export const PROPOSAL_LIFETIME_MS = 24 * 3_600_000;

export const isSettled = (p: Pick<Proposal, 'state'>): boolean =>
  p.state === 'written' || p.state === 'cancelled' || p.state === 'failed';
