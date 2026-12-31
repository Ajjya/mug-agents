import { z } from 'zod';
import { findBankDetails } from '../privacy/bank-details.js';
import { documentShape, entityId, isoDate, nonEmpty } from './common.js';
import { ORGANISATION_KINDS } from './organisation.schema.js';

/**
 * M6, Telegram intake: the organiser's notes, as received, and what the bot proposed from each.
 *
 * A note is the SOURCE of every value proposed from it, as a stored message is for mail. Each proposed value carries the
 * span of the note it came from: the VERBATIM rule applies to that span (it must be found in the note as written), not
 * to the stored value, which code derives from the span ("23 Feb" -> 2027-02-23, "50 people" -> 50). A note holding a
 * bank detail is never stored.
 */

const noBankDetail = (v: string): boolean => findBankDetails(v).length === 0;
const noteText = nonEmpty.refine(noBankDetail, 'a note with a bank detail is never stored');

const NOTE_STATES = [
  /** Proposed, waiting for the organiser's buttons. */
  'pending',
  /** No event matched and the organiser chose "New event": waiting for the title, as a reply. */
  'awaiting_title',
  'written',
  'cancelled',
] as const;

/** What a proposed field writes. Each kind has one writer (src/telegram/apply.ts). */
const NOTE_FIELD_KEYS = [
  'date',
  'startTime',
  'endTime',
  'city',
  'venue',
  'venueAddress',
  'venueContactName',
  'online',
  'capacity',
  'coHost',
  'foodProvided',
  'speaker',
  'speakerConfirmed',
  'talkDuration',
  'talkLanguage',
  'talkTitle',
  /** Role and company, "Role at Company", for this event. */
  'speakerAffiliation',
  'contactDetail',
  /** A line of the event's free-text notes that a linked record now holds ("NORVELA offered the room"). */
  'notesLineRemoved',
  /** M8: a co-host the note says is no longer one. Its id leaves the event; the organisation stays. */
  'coHostRemoved',
  /** M8: the venue the note says is no longer it: the link, its contact and arrival time go; physical becomes TBC. */
  'venueRemoved',
  /** M8: offered with a venue that goes: a capacity from that venue is wrong for the next one. Its own item. */
  'capacityRemoved',
  /** M8: a speaker the note says dropped out: declined for this event, through the table. Their talk stays. */
  'speakerDeclined',
  /** M12: the photo sent with the note, for the speaker it names. `value` is the file, waiting under private/. */
  'speakerPhoto',
  /** M12: "talk 2, speakers A and B": one field per speaker, `talk` the number. */
  'talkSpeaker',
] as const;

export const ProposedFieldSchema = z
  .object({
    key: z.enum(NOTE_FIELD_KEYS),
    /** The part of the note it came from, exactly as written. */
    span: nonEmpty,
    /** The value code derived from the span, as it will be stored (a string; numbers and booleans as text). */
    value: nonEmpty,
    /** For the organiser: "capacity: 50". */
    display: nonEmpty,
    /** What the record holds now, when the field is filled: writing it replaces that. */
    replaces: nonEmpty.optional(),
    /** An existing record this value names (an organisation, a speaker), by id. */
    refId: entityId.optional(),
    /** For a talkSpeaker: which talk, counted as events/talk-order.ts does. */
    talk: z.number().int().positive().optional(),
    /** Whose it is, a span of the note: a contact detail, or a fact about a speaker the note also gives a talk. */
    about: nonEmpty.optional(),
    /** The organiser's button: confirmed fields are written, nothing else. */
    confirmed: z.boolean(),
    /** The organiser answered No to it: not shown, never written. */
    dropped: z.boolean().optional(),
    /** An organisation the note names that is not stored: created on Write, only with the kind the organiser chose. */
    unknownOrg: z.boolean().optional(),
    orgKind: z.enum(ORGANISATION_KINDS).optional(),
    /** A list field (co-hosts, talks, a person's contact details) that already holds others: their names. */
    listOthers: z.array(nonEmpty).optional(),
    /** Whether this value joins the others or replaces them: from the note's own words, or the organiser's button. */
    listMode: z.enum(['join', 'replace']).optional(),
    /** A span that reads more than one way ("6:30", "03/04"): the readings, the first proposed. */
    alternatives: z
      .array(
        z
          .object({
            value: nonEmpty,
            display: nonEmpty,
            /** A reading that is a range: the end time that comes with it. */
            end: z.object({ value: nonEmpty, replaces: nonEmpty.optional() }).strict().optional(),
          })
          .strict(),
      )
      .optional(),
    /**
     * 16 Dec: the word in the value's clause that says it is not so, or replaces something ("not", "only"). Held: never
     * written until the organiser answers Added; No longer or Neither drop it.
     */
    heldFor: nonEmpty.optional(),
    /** M8, a retraction: the name the note gives what is no longer so ("Lisbon JUG"), a span of the note. */
    retracts: nonEmpty.optional(),
    /**
     * M8: what goes with this item and what follows from it, shown under it before Write: "goes with it: the venue's
     * contact", "After this: the Activation form is blocked on a venue", a warning about something already published.
     */
    consequences: z.array(nonEmpty).optional(),
    /** M8: the ids of `listOthers`, in the same order (co-hosts): what a Replaces takes off, each as its own line. */
    listOtherIds: z.array(entityId).optional(),
    /** A number far from what a meetup holds: asked, as it is more likely a slip. */
    unlikely: z.boolean().optional(),
    /** Words that may not be what they look like: a title or only a topic, a company or a second
     * speaker, a speaker or a title. Asked. */
    doubt: z.enum(['topic', 'company', 'speaker']).optional(),
    /** 16 Dec: stored organisations whose names are close to this new one: asked before a new one is offered. */
    nearOrgs: z
      .array(z.object({ id: entityId, name: nonEmpty, already: z.boolean().optional() }).strict())
      .optional(),
  })
  .strict();
export type ProposedField = z.infer<typeof ProposedFieldSchema>;

/**
 * One question to the organiser, about one field, asked only when the note does not hold the answer. Each is a
 * proposal answered with one tap; they are asked one at a time, in order.
 */
const QUESTION_KINDS = [
  'polarity',
  /** M8: a first name that two speakers on the event share: which one is meant. */
  'which',
  'same_org',
  'create_org',
  'org_kind',
  'list_mode',
  'choice',
  /** A value more likely a slip than a fact (a capacity of 1000): is it right? */
  'unlikely',
  /** A title or only a topic; a company or a second speaker; a speaker or a title (`doubt`). */
  'doubt',
] as const;
export const QuestionSchema = z
  .object({
    kind: z.enum(QUESTION_KINDS),
    /** The field it is about (an index into `fields`). */
    field: z.number().int().nonnegative(),
    prompt: nonEmpty,
    options: z.array(z.object({ label: nonEmpty, value: nonEmpty }).strict()).min(2),
    answer: nonEmpty.optional(),
  })
  .strict();
export type Question = z.infer<typeof QuestionSchema>;

export const EventCandidateSchema = z
  .object({ eventId: entityId, title: nonEmpty, why: nonEmpty })
  .strict();
export type EventCandidate = z.infer<typeof EventCandidateSchema>;

export const TelegramNoteInputSchema = z
  .object({
    updateId: z.number().int().nonnegative(),
    chatId: z.number().int(),
    messageId: z.number().int().nonnegative(),
    /** The note as written. Never one carrying a bank detail. */
    text: noteText,
    receivedAt: isoDate,
    state: z.enum(NOTE_STATES),
    /** The event the proposal is for, once known. */
    eventId: entityId.optional(),
    /** The event's version when the proposal was shown: a write against a later version is refused. */
    baseVersion: z.number().int().positive().optional(),
    /** Events the note could be about, when it matched none or several. */
    candidates: z.array(EventCandidateSchema),
    /** For a new event: the title the organiser typed as a reply. It is published (the Luma name). */
    newEventTitle: nonEmpty.refine(noBankDetail).optional(),
    /** The model's spans (on the masked note), kept so choosing another event re-proposes without a second call. */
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
    /** Questions the note leaves open, asked one at a time before the fields are shown. */
    questions: z.array(QuestionSchema).optional(),
    /** Which candidate event is being asked about now ("Is this about ...? Yes / No"). */
    candidateAt: z.number().int().nonnegative().optional(),
    /** Lines for the organiser that are not fields: what was not taken from the note, and why. */
    notes: z.array(nonEmpty),
    /** The bot's message carrying the buttons. */
    replyMessageId: z.number().int().nonnegative().optional(),
    writtenAt: isoDate.optional(),
  })
  .strict();
export const TelegramNoteSchema = TelegramNoteInputSchema.extend(documentShape);
export const TelegramNotePatchSchema = TelegramNoteInputSchema.omit({
  updateId: true,
  chatId: true,
  messageId: true,
  text: true,
  receivedAt: true,
}).partial();
export type TelegramNoteInput = z.infer<typeof TelegramNoteInputSchema>;
export type TelegramNote = z.infer<typeof TelegramNoteSchema>;
export type TelegramNotePatch = z.infer<typeof TelegramNotePatchSchema>;

/** Where getUpdates stopped, and when the bot last asked: one document, key "telegram". */
export const TelegramCursorInputSchema = z
  .object({
    key: z.literal('telegram'),
    /** The next update_id to ask for (the last handled + 1). */
    offset: z.number().int().nonnegative(),
    lastPolledAt: isoDate,
    /** M7: when the bot first said that a receipt sent as a file keeps its quality. Said once. */
    photoHintAt: isoDate.optional(),
  })
  .strict();
export const TelegramCursorSchema = TelegramCursorInputSchema.extend(documentShape);
export const TelegramCursorPatchSchema = TelegramCursorInputSchema.omit({ key: true }).partial();
export type TelegramCursor = z.infer<typeof TelegramCursorSchema>;

/**
 * M7: which Telegram message shows which proposal, and the proposal version it shows. The bot's own state: the
 * proposal does not know Telegram. A proposal changed on the page is edited here by the sync loop.
 */
export const TelegramMessageInputSchema = z
  .object({
    proposalId: entityId,
    messageId: z.number().int().nonnegative(),
    renderedVersion: z.number().int().nonnegative(),
  })
  .strict();
export const TelegramMessageSchema = TelegramMessageInputSchema.extend(documentShape);
export const TelegramMessagePatchSchema = TelegramMessageInputSchema.omit({
  proposalId: true,
}).partial();
export type TelegramMessage = z.infer<typeof TelegramMessageSchema>;
