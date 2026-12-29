import { z } from 'zod';
import { findBankDetails } from '../privacy/bank-details.js';
import { documentShape, entityId, isoDate, nonEmpty } from './common.js';
import { ProposedFieldSchema } from './telegram.schema.js';

/**
 * M9: mail as a producer into the proposal queue. Two shapes live here.
 *
 *  - A FACT (`mail_facts`): one value for one field of one event, as code parsed it from a span of a linked message,
 *    with every message that stated it. Keyed (event, field, subject, value): the same fact in two messages is one
 *    document with two sources. A fact is read from mail once, and offered only while a consumer waits on its field.
 *  - A MAIL ITEM: a fact as a proposal shows it, a note's ProposedField plus who said it. The note pipeline's
 *    questions, guards and writer work on it unchanged.
 *
 * Mail is untrusted. Nothing here holds a body, a subject or model output beyond a span and its sentence, both checked
 * verbatim against the stored redacted body and bounded; no string may hold a bank detail.
 */

const noBankDetail = (v: string): boolean => findBankDetails(v).length === 0;
const text = nonEmpty.refine(noBankDetail, 'a bank detail is never stored');

/** The fields mail may fill in M9: each one a consumer reads (see `wants` in readiness.ts). */
export const MAIL_FIELD_KEYS = [
  'startTime',
  'endTime',
  'capacity',
  'city',
  'venue',
  'venueAddress',
  'foodProvided',
  'talkDuration',
  'talkLanguage',
  'speakerConfirmed',
] as const;
export type MailFieldKey = (typeof MAIL_FIELD_KEYS)[number];

/** Who said it: resolved in code from the stored headers and the contacts, never from the model. */
export const MailSenderSchema = z
  .object({
    /** The contact's name, else the header's display name, else the address's domain. */
    display: text.max(120),
    /** The contact's role ("venue", "speaker"), when the address is a contact. */
    role: nonEmpty.max(40).optional(),
    /** The address is not a stored contact. */
    unknown: z.literal(true).optional(),
  })
  .strict();
export type MailSender = z.infer<typeof MailSenderSchema>;

export const MailSourceSchema = z
  .object({
    messageId: entityId,
    from: MailSenderSchema,
    receivedAt: isoDate,
    /** The sentence that states it, verbatim in the stored redacted body. */
    sentence: text.max(400),
    /** The words of the sentence the value was parsed from, verbatim in it. */
    span: text.max(200),
    /**
     * The value was read IN CODE from the message, not pointed at by the model: a postal address the redaction
     * masked. `sentence` and `span` are then the address line itself, which the model never saw.
     */
    readInCode: z.literal(true).optional(),
    /** A cue word in the span's clause ("no longer", "won't"): asked, never written silently. */
    heldFor: nonEmpty.max(40).optional(),
  })
  .strict();
export type MailSource = z.infer<typeof MailSourceSchema>;

export const MAIL_FACT_STATES = [
  /** Read and valid, but nothing waits on its field (or a contradiction is not allowed): not offered. */
  'dormant',
  /** Wanted, but over the per-run cap: offered on a later run. */
  'waiting',
  /** On an open mail proposal. */
  'proposed',
  'written',
  /** Declined by the organiser: this value for this field is never offered again. */
  'declined',
  /** Its event passed, or nothing waits on it any more, while it was proposed. */
  'lapsed',
  /** The record now holds another value from a source newer than the mail. */
  'superseded',
  /** The record already holds this value, set another way. */
  'on_record',
] as const;
export type MailFactState = (typeof MAIL_FACT_STATES)[number];

export const MailFactInputSchema = z
  .object({
    eventId: entityId,
    field: z.enum(MAIL_FIELD_KEYS),
    /** The speaker a talk field or a confirmation is about; absent for event fields. */
    subjectId: entityId.optional(),
    /** The value as code parsed it, as text ("18:30", "50", "true"). Part of the key. */
    value: text.max(200),
    /** For the organiser: "start time: 18:30". */
    display: text.max(240),
    /** A clock that reads two ways ("6:30"): the other reading, asked before Write. */
    alternatives: z.array(nonEmpty.max(20)).max(3).optional(),
    sources: z.array(MailSourceSchema).min(1).max(20),
    state: z.enum(MAIL_FACT_STATES),
    proposalId: entityId.optional(),
    /** When it was declined, and on which proposal. No text: the wording lives once, on the sources. */
    declinedAt: isoDate.optional(),
    declinedOn: entityId.optional(),
    history: z.array(z.object({ at: isoDate, what: text.max(300) }).strict()).max(50),
  })
  .strict();
export const MailFactSchema = MailFactInputSchema.extend(documentShape);
export const MailFactPatchSchema = MailFactInputSchema.pick({
  display: true,
  alternatives: true,
  sources: true,
  state: true,
  proposalId: true,
  declinedAt: true,
  declinedOn: true,
  history: true,
})
  .partial()
  .strict();
export type MailFactInput = z.infer<typeof MailFactInputSchema>;
export type MailFact = z.infer<typeof MailFactSchema>;
export type MailFactPatch = z.infer<typeof MailFactPatchSchema>;

/** Why an item left a proposal without being written or declined. */
export const MAIL_ITEM_CLOSED = ['on_record', 'superseded', 'lapsed'] as const;

/** A fact as a proposal shows it: the note's field, plus the fact, who said it, and what the record held. */
export const MailItemSchema = ProposedFieldSchema.extend({
  factId: entityId,
  sources: z.array(MailSourceSchema).min(1).max(20),
  /** The field's value on the record when it was proposed ("(empty)" when empty), and where that came from. */
  basis: z
    .object({ value: nonEmpty.max(200).optional(), source: nonEmpty.max(200).optional() })
    .strict(),
  closed: z.enum(MAIL_ITEM_CLOSED).optional(),
  closedWhy: text.max(300).optional(),
}).strict();
export type MailItem = z.infer<typeof MailItemSchema>;

export const mailFactKey = (f: {
  eventId: string;
  field: MailFieldKey;
  subjectId?: string | undefined;
  value: string;
}): string => `${f.eventId}|${f.field}|${f.subjectId ?? ''}|${f.value}`;
