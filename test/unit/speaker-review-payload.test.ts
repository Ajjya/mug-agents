import { describe, expect, it } from 'vitest';
import {
  ApprovalPayloadSchema,
  ApprovalRequestInputSchema,
  DecisionValueSchema,
  payloadKind,
} from '../../src/approvals/approval.schema.js';
import { assertEditMatches } from '../../src/approvals/approvals.service.js';
import { formatRequest } from '../../src/approvals/format.js';
import { InvalidEditError } from '../../src/approvals/plan-review.payload.js';
import { SpeakerReviewPayloadSchema } from '../../src/approvals/speaker-review.payload.js';
import { toStorage } from '../../src/domain/common.js';
import { ID_A } from '../support/fixtures.js';
import {
  approvalRequestInput,
  planReviewPayload,
  speakerReviewPayload,
} from '../support/approval-fixtures.js';

describe('speaker review payload', () => {
  it('parses, and a payload is exactly one kind', () => {
    const p = speakerReviewPayload();
    expect(SpeakerReviewPayloadSchema.parse(p)).toEqual(p);
    expect(payloadKind(ApprovalPayloadSchema.parse(p))).toBe('speaker_messages');
    expect(payloadKind(ApprovalPayloadSchema.parse(planReviewPayload()))).toBe('plan_review');
    expect(() => ApprovalPayloadSchema.parse({ ...p, theme: 'x' })).toThrow();
  });

  it('rejects an empty draft list and a duplicated draft', () => {
    const p = speakerReviewPayload();
    expect(SpeakerReviewPayloadSchema.safeParse({ ...p, drafts: [] }).success).toBe(false);
    const first = p.drafts[0];
    expect(first).toBeDefined();
    expect(SpeakerReviewPayloadSchema.safeParse({ ...p, drafts: [first, first] }).success).toBe(
      false,
    );
  });

  it('an approval request and an edit decision stored with one still parse', () => {
    const payload = speakerReviewPayload();
    expect(() =>
      toStorage(
        ApprovalRequestInputSchema,
        approvalRequestInput({
          kind: 'speaker_messages',
          threadId: `event:${ID_A}:speakers`,
          nodeName: 'requestApproval',
          payload,
        }),
      ),
    ).not.toThrow();
    expect(
      DecisionValueSchema.safeParse({ decision: 'edit', editedPayload: payload }).success,
    ).toBe(true);
  });
});

describe('editing', () => {
  it('an edit of the wrong kind is refused, both ways', () => {
    expect(() => {
      assertEditMatches(speakerReviewPayload(), planReviewPayload());
    }).toThrow(InvalidEditError);
    expect(() => {
      assertEditMatches(planReviewPayload(), speakerReviewPayload());
    }).toThrow(InvalidEditError);
  });
});

describe('formatting speaker approvals', () => {
  const stamp = {
    _id: 'f'.repeat(24),
    version: 1,
    createdAt: '2026-11-10T10:00:00.000Z',
    updatedAt: '2026-11-10T10:00:00.000Z',
  };
  it('shows recipient, kind, reason and the text', () => {
    const text = formatRequest(
      {
        ...approvalRequestInput({
          kind: 'speaker_messages',
          threadId: `event:${ID_A}:speakers`,
          payload: speakerReviewPayload(),
        }),
        ...stamp,
      },
      { threadId: `event:${ID_A}:speakers`, status: 'awaiting_decision', next: [], calls: [] },
      null,
    );
    expect(text).toContain('to Wendeline Gooseberry');
    expect(text).toContain('invitation round 1');
    expect(text).toContain('why: status idea and T-6w reached');
    expect(text).toContain('Would you speak at');
  });
});
