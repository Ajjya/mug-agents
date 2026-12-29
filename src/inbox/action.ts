import type { TriageOutput } from './triage.schema.js';

/**
 * `action_required`: the ORGANISER must act on or answer this message, because it asks for something whose answer
 * the agent does not hold ("What time will the pizza arrive?" is true; "How much time do you give speakers?" is
 * false: the event record holds that). Kept apart from `needs_human`, which is the model's own safety flag (unsure,
 * odd, or instructions aimed at it) and the injection defence: the two are never merged.
 *
 * Derived in code, with no extra question to the model:
 *  - a `calendar_invite` is always true: an invitation needs an RSVP. This is what makes the field right for
 *    rule-decided invites, which never reach a model and carry the rule summary's `unclear` default;
 *  - a `document_share` is always true: someone shared a document with us, and it has to be opened and filed;
 *  - otherwise `asks_question`, which the prompt defines as "a reply or an action is expected from us". A
 *    `platform_notification` from a relay (Slack, monday.com) goes to the model and is decided this way; a
 *    platform notice (Meetup, Luma) never reaches a model and carries the rule summary's `unclear`, so false.
 * What this cannot see is the second half of the definition (whether the agent already holds the answer): a
 * question the event record answers comes out as a false alarm.
 *
 * A `newsletter_or_noise` stays false by design: a broadcast has nothing to answer.
 */
export function deriveActionRequired(
  output: Pick<TriageOutput, 'sentiment_decision' | 'intent'> | undefined,
): boolean {
  if (output?.intent === 'calendar_invite' || output?.intent === 'document_share') return true;
  return output?.sentiment_decision === 'asks_question';
}
