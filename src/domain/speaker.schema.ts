import { z } from 'zod';
import { documentShape, entityId, isoDate, nonEmpty } from './common.js';

export const SPEAKER_STATUSES = [
  'idea',
  'invited',
  'confirmed',
  'abstract_received',
  'slides_received',
  'thanked',
  'declined',
] as const;

/**
 * How to reach a speaker where email does not (yet) apply. First contact is usually a person on LinkedIn;
 * an address appears later, for some, when they reply. A speaker with handles and no email is the normal
 * first state, not an error.
 */
export const SPEAKER_HANDLE_KINDS = ['linkedin', 'whatsapp', 'other'] as const;
export type SpeakerHandleKind = (typeof SPEAKER_HANDLE_KINDS)[number];
export const SpeakerHandlesSchema = z
  .object({
    linkedin: nonEmpty.optional(),
    whatsapp: nonEmpty.optional(),
    other: nonEmpty.optional(),
  })
  .strict();

/**
 * Where a speaker can be READ about, never how to REACH them: `handles` owns everything used to reach a
 * person (LinkedIn included). A LinkedIn URL has exactly one home, `handles.linkedin`.
 */
export const SpeakerLinksSchema = z
  .object({
    github: z.url().optional(),
    website: z.url().optional(),
  })
  .strict();

export const SpeakerEventStatusSchema = z
  .object({
    eventId: entityId,
    status: z.enum(SPEAKER_STATUSES),
    updatedAt: isoDate,
    /**
     * When mail from this speaker last arrived and was linked to this event (set by the inbox, never by
     * the Speakers agent). Any inbound message counts, classified or not: it pauses chasing until a
     * human acts. Independent of `updatedAt`, which dates the STATUS.
     */
    lastInboundAt: isoDate.optional(),
    /** Why the status was set, when a human gave a reason (`speakers remove`). Cleared by the next status change. */
    statusReason: z.string().trim().min(1).optional(),
  })
  .strict();

/**
 * How an address came to be on a speaker. Two ways, and both are kept apart in the data:
 *  - `seeded`: typed by the organiser in a seed file, because they know it. A CLAIM.
 *  - `adopted`: read from the sender of an inbound message a human linked to this speaker with
 *    `inbox link --adopt-address`: a message that actually came from that person. EVIDENCE.
 * One address may carry both (the claim and the evidence agree). Where they disagree (a seeded address already
 * on another speaker, adopted or seeded), the seed says so and changes neither: nothing is silently preferred.
 */
export const EMAIL_SOURCES = ['seeded', 'adopted'] as const;
export type EmailSource = (typeof EMAIL_SOURCES)[number];
export const SpeakerEmailSourceSchema = z
  .object({
    address: z.email().toLowerCase(),
    source: z.enum(EMAIL_SOURCES),
    /** When it was seeded or adopted. */
    at: isoDate,
    /** adopted: the inbound message whose sender it is. */
    fromMessageId: entityId.optional(),
  })
  .strict();
export type SpeakerEmailSource = z.infer<typeof SpeakerEmailSourceSchema>;

/** Stable, database-independent key (e.g. `ana-ferreira`): what a seed file and a corpus manifest use. */
export const SPEAKER_HANDLE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const SpeakerInputSchema = z
  .object({
    name: nonEmpty,
    /**
     * How the speaker likes to be addressed, entered by a human. Used in greetings when present, else
     * the full name. Never derived: no code splits or shortens `name`, because names do not divide
     * into first and last the same way across cultures.
     */
    preferredName: nonEmpty.optional(),
    handle: z
      .string()
      .regex(SPEAKER_HANDLE_RE, 'must be a lower-case slug like "ana-ferreira"')
      .optional(),
    /**
     * Every address this person writes from: may be empty, lower-cased (so the unique index is effectively
     * case-insensitive), unique across speakers. Exactly two ways in, both by a human, and `emailSources` says
     * which, per address (EMAIL_SOURCES):
     *  - seeded: the organiser typed it in the speakers seed file (`npm run seed-speakers`);
     *  - adopted: the sender of a message a human linked to this speaker (`inbox link --adopt-address`).
     * Both pass one check (checkSpeakerAddress in speaker-address.ts).
     *
     * NOTHING A MODEL PRODUCES MAY EVER BECOME AN ADDRESS, by either path or any other. Not a triage summary, not a
     * mention in a message, not a drafted text, not a suggested speaker: a model can be wrong, or be steered by
     * whoever wrote the mail, and an address decides where a reply goes. (This rule was first written after a
     * model invented a speaker; it was then applied to the seed as well, which is a human's input, and cost every
     * link. It belongs to models, and to models it still applies in full.) test/unit/speaker-emails-writers.test.ts
     * fails if any other code writes this field.
     */
    emails: z
      .array(z.email().toLowerCase())
      .refine((a) => new Set(a).size === a.length, 'must not repeat an address'),
    /**
     * Where each address came from: one entry per address and source. Absent on speakers stored before it existed;
     * an address with no entry was added before provenance was recorded.
     */
    emailSources: z.array(SpeakerEmailSourceSchema).optional(),
    handles: SpeakerHandlesSchema,
    topics: z.array(nonEmpty),
    /**
     * The organiser's own summary of this person, used to FIND speakers (retrieval, suggest-speakers). Never published,
     * and not what a listing prints: the published bio is the event's `speakers[].aboutTheAuthor`, verbatim as the
     * speaker wrote it for that talk. (M5 renamed this from `bio` so the two cannot be confused.)
     *
     * There is no photo here: a speaker's photo is on the event (`speakers[].photo`), a file the organiser supplied,
     * with where it came from. The URL field `photoUrl` was removed in M5 (scripts/migrate-speaker-m5.ts).
     */
    searchSummary: z.string().optional(),
    links: SpeakerLinksSchema,
    perEvent: z.array(SpeakerEventStatusSchema),
  })
  .strict();

export const SpeakerSchema = SpeakerInputSchema.extend(documentShape);
export const SpeakerPatchSchema = SpeakerInputSchema.partial();

export type SpeakerStatus = (typeof SPEAKER_STATUSES)[number];
export type SpeakerInput = z.infer<typeof SpeakerInputSchema>;
export type Speaker = z.infer<typeof SpeakerSchema>;
export type SpeakerPatch = z.infer<typeof SpeakerPatchSchema>;
