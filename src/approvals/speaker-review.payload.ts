import { z } from 'zod';
import { ENTITY_ID_RE } from '../domain/common.js';
import { MESSAGE_KINDS } from '../domain/message.schema.js';

const hexId = z.string().regex(ENTITY_ID_RE, 'must be a 24-character hex id');
const text = (max: number) => z.string().trim().min(1).max(max);

const ReviewDraftSchema = z
  .object({
    messageId: hexId,
    speakerId: hexId,
    /** The recipient, as a human reads it. Chosen by code, never by the model. */
    speakerName: text(200),
    kind: z.enum(MESSAGE_KINDS),
    round: z.number().int().min(1),
    reason: text(500),
    subject: text(300),
    body: text(8000),
  })
  .strict();

/**
 * What the Speakers agent asked approval for, until it was removed on 1 January 2027. Nothing writes one any more: the
 * schema stays so that the requests stored before then can still be read (`approvals show`).
 */
export const SpeakerReviewPayloadSchema = z
  .object({
    eventId: hexId,
    eventTitle: text(200),
    drafts: z.array(ReviewDraftSchema).min(1).max(100),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.drafts.forEach((d, i) => {
      if (seen.has(d.messageId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['drafts', i, 'messageId'],
          message: 'each draft at most once',
        });
      }
      seen.add(d.messageId);
    });
  });

export type SpeakerReviewPayload = z.infer<typeof SpeakerReviewPayloadSchema>;
