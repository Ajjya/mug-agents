import { z } from 'zod';
import { findBankDetails } from '../privacy/bank-details.js';
import { documentShape, entityId, isoDate, nonEmpty } from './common.js';

/**
 * The hard rule of src/privacy/bank-details.ts, on every string the record holds: a value that looks like a bank
 * detail (an IBAN, a labelled SWIFT or account number) is refused, so it can never be stored. Applied per field
 * (`text`, `optionalText`, `url`), so every string of the record passes through it.
 */
const BANK_DETAIL_MESSAGE =
  'looks like a bank detail (IBAN, SWIFT, account number): bank details are never stored';
const noBankDetail = (v: string): boolean => findBankDetails(v).length === 0;
/** Non-empty, trimmed, and never a bank detail. */
const text = nonEmpty.refine(noBankDetail, BANK_DETAIL_MESSAGE);
/** Any string (may be empty), never a bank detail. */
const anyText = z.string().refine(noBankDetail, BANK_DETAIL_MESSAGE);
const url = z.url().refine(noBankDetail, BANK_DETAIL_MESSAGE);

export const EVENT_PHASES = [
  'idea',
  'planning',
  'venue_confirmed',
  'published',
  'done',
  'cancelled',
] as const;

/** Shorter than this, an identifier matches too much mail to identify one event. */
const MIN_EVENT_IDENTIFIER_LENGTH = 8;
/** An alias or external id: of an event, and (M6) an alias of an organisation. One rule for both. */
export const EventIdentifierSchema = z
  .string()
  .trim()
  .min(
    MIN_EVENT_IDENTIFIER_LENGTH,
    `an alias or external id shorter than ${String(MIN_EVENT_IDENTIFIER_LENGTH)} characters is too loose`,
  )
  .refine(noBankDetail, BANK_DETAIL_MESSAGE);

const AgendaItemSchema = z
  .object({
    speakerId: entityId.optional(),
    title: text,
    startsAt: isoDate.optional(),
    durationMin: z.number().int().positive().optional(),
  })
  .strict();

// ---- M5: the event record ------------------------------------------------------------------------
//
// Where each field comes from (docs/record.md, "The event record"): A = the MUG New Event Activation Form, B = the organiser's
// own event document, C = the non-employee expense report. Every M5 field is optional: an event is born nearly empty
// and filled by confirmed proposals, and a record stored before M5 is still valid as it is.

/** Local wall-clock time, 24h, in EVENT_TIME_ZONE. (B: "Time: 18h-22h") */
export const LocalTimeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM, 24-hour, local time');

/** A: venue details are a name and address, or `Virtual`, or `TBC`. */
export const VENUE_MODES = ['physical', 'virtual', 'tbc'] as const;
export type VenueMode = (typeof VENUE_MODES)[number];

/**
 * Exactly one way to name a person. `contactId` (a stored contact) and `speakerId` (a stored speaker) are references;
 * `name` is free text, used only for someone stored nowhere, and `missing` and `import` report every one of those so
 * they can be added.
 */
export const PersonRefSchema = z
  .object({ contactId: entityId.optional(), speakerId: entityId.optional(), name: text.optional() })
  .strict()
  .refine(
    (r) => [r.contactId, r.speakerId, r.name].filter((v) => v !== undefined).length === 1,
    'name exactly one of contactId, speakerId or name',
  );
export type PersonRef = z.infer<typeof PersonRefSchema>;

/**
 * Who runs a segment: a co-organiser, so a contact, never a speaker; or `organiser: true`, the owner themself, resolved
 * from config (ORGANISER_NAME / ORGANISER_EMAIL) and never a contact: one record of the owner, not two. Free text only
 * for someone not in contacts. A contact is the PERSON: a role that changes later does not alter a past record.
 */
export const RunnerRefSchema = z
  .object({
    contactId: entityId.optional(),
    organiser: z.literal(true).optional(),
    name: text.optional(),
  })
  .strict()
  .refine(
    (r) => [r.contactId, r.organiser, r.name].filter((v) => v !== undefined).length === 1,
    'name exactly one of contactId, organiser or name',
  );
export type RunnerRef = z.infer<typeof RunnerRefSchema>;

const EventVenueSchema = z
  .object({
    /**
     * A. The venue's NAME and ADDRESS are not here: they live on the venue organisation (`venueOrganisationId`), the
     * one place they are kept. The expected size is `capacity`, on the event.
     */
    mode: z.enum(VENUE_MODES),
    /** The person at the venue who arranges the room. */
    contactId: entityId.optional(),
    /** §5.2: when the organisers can arrive to set up, local time (the venue says it in mail). */
    arrivalTime: LocalTimeSchema.optional(),
  })
  .strict();

/** B: what the listing (Luma) says, apart from the speakers and the event details. */
export const ListingSchema = z
  .object({
    /** B: the opening line ("Join us for a joint edition of ..."). */
    headline: text.optional(),
    /** B: the paragraph under the headline. */
    description: text.optional(),
    /** B: the text after the structured blocks ("Take this opportunity ...", "Let's build ..."), lines kept. */
    outro: text.optional(),
    /** B: "Register now — it's FREE". */
    free: z.boolean().optional(),
    /** B: "Food & Drinks Provided". */
    foodProvided: z.boolean().optional(),
    /** B: "only registered people get in". */
    registrationRestricted: z.boolean().optional(),
    /** B: the restriction as the listing words it, verbatim. */
    registrationNotice: text.optional(),
    registrationUrl: url.optional(),
    /** B: the speaker-application form. */
    speakerFormUrl: url.optional(),
    /** B: the MUG LinkedIn page. */
    communityPageUrl: url.optional(),
  })
  .strict();

/**
 * Where a proposed value came from. A value without one is shown as "no source" by `show` and `missing`: it is
 * visible, never silently authoritative.
 */
const FIELD_SOURCE_KINDS = [
  'mail',
  'paste',
  'organiser',
  'planner_brief',
  'telegram',
  'note',
] as const;
export const FieldSourceSchema = z
  .object({
    kind: z.enum(FIELD_SOURCE_KINDS),
    /** `mail`: the stored message it was read from (a linked message). */
    messageId: text.optional(),
    /** `telegram`: the stored note (telegram_notes) it was read from. */
    noteId: entityId.optional(),
    /** M7 `note`: the proposal (proposals) it was read from, and the surface the note was written on. */
    proposalId: entityId.optional(),
    surface: z.enum(['telegram', 'web']).optional(),
    /** `mail` / `paste` / `telegram`: the sentence or span that states it, verbatim. */
    quote: text.optional(),
    /** `organiser`: their own words on where it comes from. */
    note: text.optional(),
  })
  .strict()
  .refine(
    (s) =>
      (s.kind !== 'mail' || (s.messageId !== undefined && s.quote !== undefined)) &&
      (s.kind !== 'paste' || s.quote !== undefined) &&
      (s.kind !== 'telegram' || (s.noteId !== undefined && s.quote !== undefined)) &&
      (s.kind !== 'note' || (s.proposalId !== undefined && s.quote !== undefined)),
    'a mail source names its message and quotes its sentence; a paste source quotes its span; a note source names its note and quotes its span',
  );
export type FieldSource = z.infer<typeof FieldSourceSchema>;

/** A: expected size, with where the number came from. */
export const CapacitySchema = z
  .object({ value: z.number().int().positive(), source: FieldSourceSchema.optional() })
  .strict();
export type Capacity = z.infer<typeof CapacitySchema>;

export const SpeakerPhotoSchema = z
  .object({
    /**
     * Repository-relative, under private/events/<eventId>/. Supplied by the organiser; never fetched. A usable image
     * (JPEG, PNG, GIF, WebP): a phone's HEIC is converted, and the file as shot is `original`.
     */
    path: text,
    /** The file as supplied, when `path` is a conversion of it (HEIC -> JPEG). */
    original: text.optional(),
    addedAt: isoDate,
    /** The organiser's own words on where it came from ("sent on LinkedIn"): it decides whether it may be published. */
    source: text,
  })
  .strict();
export type SpeakerPhoto = z.infer<typeof SpeakerPhotoSchema>;
/** A photo of the event itself (§5.5): same shape, no speaker. */
const EventPhotoSchema = SpeakerPhotoSchema;

const SpeakerDeckSchema = z.object({ path: text, addedAt: isoDate }).strict();

/**
 * B: one talk at this event. The PERSON is the `speakers` document (`speakerId`): their name and LinkedIn are read
 * from there and never copied here. Whether they are confirmed is their `perEvent` status for this event, never a flag
 * here.
 */
export const EventSpeakerSchema = z
  .object({
    speakerId: entityId,
    /** B: the line beside their name in the listing ("Data Gardener at Sprocket & Co."). Per event: roles change. */
    affiliation: text.optional(),
    /** B: "Language:". */
    language: text.optional(),
    /** B: "Title:". */
    title: text.optional(),
    /** M12: a short title for the talk's slide, when `title` does not fit it. The post and the listing use `title`. */
    displayTitle: text.optional(),
    /** B: "Abstract:". */
    abstract: text.optional(),
    /**
     * B: "About the author:", as the speaker wrote it for this talk, VERBATIM: this is what is published. Not to be
     * confused with `speaker.searchSummary`, the organiser's own summary used to find speakers, which is never published.
     */
    aboutTheAuthor: text.optional(),
    /** B: "Duration:", in minutes. */
    durationMinutes: z.number().int().positive().optional(),
    photo: SpeakerPhotoSchema.optional(),
    deck: SpeakerDeckSchema.optional(),
  })
  .strict();
export type EventSpeaker = z.infer<typeof EventSpeakerSchema>;

export const RUN_OF_SHOW_KINDS = [
  'opening',
  'host_talk',
  'speaker',
  'quiz_announce',
  'quiz',
  'closing',
] as const;
export type RunOfShowKind = (typeof RUN_OF_SHOW_KINDS)[number];

/** B: one segment of the run of show. The order is the array's order: there is no separate order field to disagree with it. */
export const RunOfShowItemSchema = z
  .object({
    kind: z.enum(RUN_OF_SHOW_KINDS),
    /** `speaker` segments: whose talk (one of the event's `speakers`). */
    speakerId: entityId.optional(),
    /** The others who give the same talk with them, in order (M12). Read both with `segmentSpeakers`. */
    coSpeakerIds: z.array(entityId).min(1).optional(),
    /** `host_talk`: who presents. A host presenter is not one of the event's speakers. */
    presenter: PersonRefSchema.optional(),
    /** Who runs (introduces) the segment. Absent on a talk given by a note, until someone is assigned. */
    runBy: RunnerRefSchema.optional(),
    notes: text.optional(),
  })
  .strict();
export type RunOfShowItem = z.infer<typeof RunOfShowItemSchema>;

// ---- C: the non-employee expense report ----------------------------------------------------------

export const EXPENSE_CATEGORIES = ['travel', 'food_beverage', 'other'] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

/** A calendar day, ISO. The form's MM/DD/YY is produced only when the form is (src/events/expense-form.ts). */
export const IsoDaySchema = z.iso.date();

/** One printed line of a receipt, copied exactly as printed. */
export const ReceiptLineSchema = z
  .object({
    /** The item or discount text as printed ("CERVEJA C/ALC G/F SAMPLE 24X20CL", "Desconto/Poupanca"). */
    text,
    /** The amount as printed ("26,90"). */
    printed: text,
    kind: z.enum(['item', 'discount']),
  })
  .strict();
export type ReceiptLine = z.infer<typeof ReceiptLineSchema>;

/**
 * C: one line of the expense report. Amounts in cents (integers: no float drift); totals are COMPUTED
 * (src/events/expense-rules.ts) and there is no field to type one into.
 */
export const ExpenseLineSchema = z
  .object({
    date: IsoDaySchema,
    /**
     * The merchant as the form shows it: the fiscal name exactly as printed (the "S.A." or "Lda" on it), never a
     * friendlier spelling; except a ride invoice, which shows the platform ("Bolt") by rule (`formMerchant`), the
     * driver's company staying in `receipt.merchant`.
     */
    merchant: text,
    description: text,
    category: z.enum(EXPENSE_CATEGORIES),
    currency: z.string().regex(/^[A-Z]{3}$/, 'an ISO 4217 code, e.g. EUR'),
    amountCents: z.number().int().positive(),
    reimbursable: z.boolean(),
    /** Why the rules flagged or refused it, in the form's own words. */
    reasons: z.array(text).optional(),
    receipt: z
      .object({
        /** Repository-relative copy under private/events/<eventId>/receipts/. */
        path: text,
        /** The issuer's name as printed, when the form shows another (a ride: the driver's company). */
        merchant: text.optional(),
        /** The printed lines this expense line covers (a split receipt: each part names its own). */
        lines: z.array(ReceiptLineSchema),
        /** The receipt's printed total: the amount of a single line, and what the two parts of a split make. */
        printedTotal: text,
        /** `ocr`: read from an image of the receipt, so every value was checked against the file by the organiser. */
        read: z.enum(['text_layer', 'ocr']),
      })
      .strict()
      .optional(),
    /**
     * Why there is no receipt, in the organiser's words ("paid cash, no receipt issued"). Without a receipt or this, the
     * report is refused (src/events/expense-guards.ts); the schema lets such a line be read, so it can be put right.
     */
    noReceiptReason: text.optional(),
  })
  .strict();
export type ExpenseLine = z.infer<typeof ExpenseLineSchema>;

/** Filled after the event. Absent before it: that is a normal state, not an incomplete record. */
const OutcomeSchema = z
  .object({
    attendance: z.number().int().min(0),
    wentWell: anyText,
    wentBadly: anyText,
  })
  .strict();
export type Outcome = z.infer<typeof OutcomeSchema>;

/**
 * An email address or phone number the organiser wrote in a note, kept as a fact about this event with the note as its
 * source. Found in CODE before any model sees the note (the model gets the masked text), so masking never loses one.
 * Not a contact: contacts are the outbound allow-list, and adding to it stays a separate, deliberate step.
 */
const CONTACT_DETAIL_KINDS = ['email', 'phone'] as const;
export const ContactDetailSchema = z
  .object({
    kind: z.enum(CONTACT_DETAIL_KINDS),
    /** As written, whitespace trimmed (an email lower-cased). */
    value: text,
    /** Whose it is, as the note names them, when it does: a verbatim span. */
    about: text.optional(),
    source: FieldSourceSchema,
  })
  .strict();
export type ContactDetail = z.infer<typeof ContactDetailSchema>;

/**
 * What `missing` calls done: the organiser's record that an output was produced (a form submitted, a post published),
 * and on which day. Speaker posts are one per speaker. Never inferred from a date.
 */
export const PRODUCED_OUTPUTS = [
  'activation_form',
  'listing',
  'announcement',
  'speaker_post',
  'event_deck',
  'mc_script',
  'thank_you_post',
  'closing_form',
  'expense_report',
] as const;
export type ProducedOutput = (typeof PRODUCED_OUTPUTS)[number];

/** The outputs that leave the system: between "can be produced" and "published" they are handed to a chat. */
export const PUBLISHED_OUTPUTS = [
  'announcement',
  'speaker_post',
  'listing',
  'thank_you_post',
] as const;
export type PublishedOutput = (typeof PUBLISHED_OUTPUTS)[number];
export const isPublishedOutput = (o: string): o is PublishedOutput =>
  (PUBLISHED_OUTPUTS as readonly string[]).includes(o);

/**
 * The texts a chat writes and hands over: those, and the MC script, which is not published. The organiser reads from it on
 * the evening, so it has no URL and no image, and nothing is recorded afterwards.
 */
export const CHAT_OUTPUTS = [...PUBLISHED_OUTPUTS, 'mc_script'] as const;
export type ChatOutput = (typeof CHAT_OUTPUTS)[number];
export const isChatOutput = (o: string): o is ChatOutput =>
  (CHAT_OUTPUTS as readonly string[]).includes(o);

/**
 * What can wait as `produced`: those, and the expense report, which is not published either. It is two files the organiser
 * attaches to the closing form, so it has no URL, and it is done by `event produced`.
 */
export const HANDED_OVER_OUTPUTS = [...CHAT_OUTPUTS, 'expense_report'] as const;
export type HandedOverOutput = (typeof HANDED_OVER_OUTPUTS)[number];

/** Where a published output is: a web address, never another scheme. */
export const PublishedUrlSchema = url.refine(
  (u) => /^https?:\/\//i.test(u),
  'a web address (https://...)',
);

/** One fact the Luma page shows, as it was when its text was written (events/listing-facts.ts). */
export const ShownFactSchema = z.object({ key: text, label: text, value: anyText }).strict();
export type ShownFact = z.infer<typeof ShownFactSchema>;

const speakerPostNamesSpeaker = [
  (p: { output: string; speakerId?: string | undefined }): boolean =>
    (p.output === 'speaker_post') === (p.speakerId !== undefined),
  'a speaker post names its speaker; no other output does',
] as const;

/**
 * Where a post's image came from. The deck may have been edited by hand, so the slide's name alone does not say what the
 * picture shows: the checksum and the time are of the very file it was drawn from. `deckBy` is decided at that moment,
 * because the build's own record of what it wrote moves on.
 */
const ImageSourceSchema = z
  .object({
    /** The slide's image, by its name then: "02-opening.png". */
    slide: text,
    deckSha256: z.string().regex(/^[0-9a-f]{64}$/),
    deckModifiedAt: isoDate,
    /** `build`: as the generator left it. `hand`: edited since, or not its own. */
    deckBy: z.enum(['build', 'hand']),
  })
  .strict();
export type ImageSource = z.infer<typeof ImageSourceSchema>;
/** For both lists below. */
const sourceHasImage = [
  (p: { image?: string | undefined; imageFrom?: unknown }): boolean =>
    p.imageFrom === undefined || p.image !== undefined,
  'only an image has a deck it came from',
] as const;

/** The expense report: the filled form, and the receipts as one PDF. */
const ReportFilesSchema = z.object({ form: text, receipts: text.optional() }).strict();

export const ProducedSchema = z
  .object({
    output: z.enum(PRODUCED_OUTPUTS),
    speakerId: entityId.optional(),
    /** The day it was done; for a published output, when it was published (the Luma page: last brought up to date). */
    on: isoDate,
    /** A published output: where it is. */
    url: PublishedUrlSchema.optional(),
    /** The files it was published from, repository-relative. */
    text: text.optional(),
    image: text.optional(),
    /** Carried over from the handover. Absent: the image is not a slide, or is from before 2026-12-31. */
    imageFrom: ImageSourceSchema.optional(),
    /** The expense report: the files that were attached. They are never written over. */
    files: ReportFilesSchema.optional(),
    /** The Luma page: the facts it shows. The expense report: its rows, as attached. The record may say otherwise since. */
    shown: z.array(ShownFactSchema).optional(),
  })
  .strict()
  .refine(...speakerPostNamesSpeaker)
  .refine(
    (p) => p.url === undefined || isPublishedOutput(p.output),
    'only a published output has a URL',
  )
  .refine(
    (p) => p.shown === undefined || p.output === 'listing' || p.output === 'expense_report',
    'only the listing and the expense report keep what they show',
  )
  .refine(
    (p) => p.files === undefined || p.output === 'expense_report',
    'only the expense report is files',
  )
  .refine(...sourceHasImage);
export type Produced = z.infer<typeof ProducedSchema>;

/**
 * An artefact that exists and has NOT gone out: readiness calls the output `produced`. Not to be confused with the
 * `produced` list above, which is older and means done. Marking the output published moves it from here to there.
 */
export const HandoverSchema = z
  .object({
    output: z.enum(HANDED_OVER_OUTPUTS),
    speakerId: entityId.optional(),
    /** When the generator finished. */
    at: isoDate,
    /** Repository-relative, under private/events/<eventId>/outputs/. Every output but the expense report. */
    text: text.optional(),
    image: text.optional(),
    /** The deck the image was drawn from. Absent: it is not a slide of the event's deck. */
    imageFrom: ImageSourceSchema.optional(),
    /**
     * What the record said, at the handover, of the slide that is the image: it prints things no text does (a short title, a
     * logo). Absent: not a slide, or one of the organiser's own, which nothing here can read.
     */
    imageShows: z
      .object({
        key: text,
        facts: z.array(
          z
            .object({ label: text, value: z.string(), picture: z.literal(true).optional() })
            .strict(),
        ),
      })
      .strict()
      .optional(),
    files: ReportFilesSchema.optional(),
    /** The facts it was made from (a text's, the report's rows): it is stale once the record says otherwise. */
    shown: z.array(ShownFactSchema).optional(),
    /** The expense report: the versions this one took the place of, newest first. One of them may be the one attached. */
    replaced: z
      .array(
        z
          .object({
            at: isoDate,
            files: ReportFilesSchema,
            shown: z.array(ShownFactSchema).optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict()
  .refine(...speakerPostNamesSpeaker)
  .refine(
    (p) =>
      p.output === 'expense_report'
        ? p.files !== undefined && p.text === undefined && p.image === undefined
        : p.files === undefined && p.text !== undefined,
    'the expense report is files; every other output is a text',
  )
  .refine(
    (p) => p.replaced === undefined || p.output === 'expense_report',
    'only the expense report keeps its earlier versions',
  )
  .refine(...sourceHasImage);
export type Handover = z.infer<typeof HandoverSchema>;

const eventShape = {
  title: text,
  /** M12: a short title for the deck's opening slide, when `title` does not fit it. */
  displayTitle: text.optional(),
  theme: text.optional(),
  phase: z.enum(EVENT_PHASES),
  /**
   * When the organiser closed it: it happened, and nothing more is asked for it (events/closing.ts). Beside the phase and
   * not one of them, so that opening it again has nothing to restore. Never on a cancelled event.
   */
  closedAt: isoDate.optional(),
  /** A: event date. The start instant (UTC); `startTime` is the same moment as local wall-clock time. */
  date: isoDate.optional(),
  /** A: the venue organisation, which holds the venue's name and address. */
  venueOrganisationId: entityId.optional(),
  /** A: "a collaboration with another user group or company": the co-hosts. Empty is "no". */
  coHostOrganisationIds: z.array(entityId),
  /** A: expected size, "dictated by your venue's capacity", with its source. */
  capacity: CapacitySchema.optional(),
  meetupUrl: url.optional(),
  /**
   * Pre-M5 slot list. Nothing fills it, and it is empty on every stored event. It overlaps
   * `speakers` and `runOfShow`; resolving that belongs to the milestone that produces a timed agenda.
   */
  agenda: z.array(AgendaItemSchema),
  notes: anyText.optional(),
  /**
   * M4d: strings that appear in the SUBJECT of mail about this event, written by the organiser. Matched as a whole
   * substring, case-insensitively, after collapsing runs of whitespace (src/domain/event-identity.ts). Unique across
   * events; see validateEventIdentifiers for the write rules.
   */
  aliases: z.array(EventIdentifierSchema).optional(),
  /** M4d: platform tokens for this event (a Luma `evt-…` id, a monday.com pulse id), matched as bare tokens in the body. */
  externalIds: z.array(EventIdentifierSchema).optional(),
  // ---- M5 ----
  /** A: city of the event. */
  city: text.optional(),
  /** B: start and end, local time. */
  startTime: LocalTimeSchema.optional(),
  endTime: LocalTimeSchema.optional(),
  venue: EventVenueSchema.optional(),
  listing: ListingSchema.optional(),
  speakers: z.array(EventSpeakerSchema).optional(),
  runOfShow: z.array(RunOfShowItemSchema).optional(),
  outcome: OutcomeSchema.optional(),
  /** §5.5: photos of the event itself, supplied by the organiser. */
  photos: z.array(EventPhotoSchema).optional(),
  /** C: filled after the event, from confirmed receipts. */
  expenses: z.array(ExpenseLineSchema).optional(),
  /** Email addresses and phone numbers from the organiser's notes, each with its note. */
  contactDetails: z.array(ContactDetailSchema).optional(),
  /** Outputs the organiser recorded as produced: `missing` reports them as done. */
  produced: z.array(ProducedSchema).optional(),
  /** Outputs whose text exists and which are not published yet. */
  handovers: z.array(HandoverSchema).optional(),
};

export const EventInputSchema = z.object(eventShape).strict();
export const EventSchema = EventInputSchema.extend(documentShape);
export const EventPatchSchema = EventInputSchema.partial();

export type EventPhase = (typeof EVENT_PHASES)[number];
export type EventInput = z.infer<typeof EventInputSchema>;
export type Event = z.infer<typeof EventSchema>;
export type EventPatch = z.infer<typeof EventPatchSchema>;
