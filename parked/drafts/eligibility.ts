import { chooseDelivery } from '../../src/agents/speakers/delivery.js';
import type { Message } from '../../src/domain/message.schema.js';
import type { Speaker } from '../../src/domain/speaker.schema.js';
import { isReservedAddress } from '../../src/domain/speaker-address.js';

/**
 * Which `messages` documents may become Gmail drafts (spec 5), pure. ALL must hold:
 *
 *  - status `draft` or `approved` (a Gmail draft is not a send, and Gmail is a better review surface);
 *  - it was drafted for email AND the speaker's delivery is `email` today (M3b's chooseDelivery): a
 *    message drafted for LinkedIn already has a task telling a person to send it by hand, and putting the
 *    same text in Gmail as well would invite sending it twice;
 *  - the address is a real one: never a reserved test domain (seed and smoke-test data);
 *  - no push has claimed it yet (it has no generated Message-ID).
 *
 * A `manual:*` or `no_contact` message is NOT an error: it is reported as not eligible, with why.
 */

export type Eligibility =
  { eligible: true; to: { name: string; address: string } } | { eligible: false; why: string };

/** RFC 2606 / 6761 names: mail to them goes nowhere, so a draft to one is seed data, not a message. */
export { isReservedAddress };

export function eligibility(
  message: Pick<Message, 'status' | 'channel' | 'body' | 'rfcMessageIdGenerated'>,
  speaker: Pick<Speaker, 'name' | 'emails' | 'handles'> | null,
): Eligibility {
  if (message.status !== 'draft' && message.status !== 'approved') {
    return { eligible: false, why: `status is ${message.status}` };
  }
  if (message.rfcMessageIdGenerated !== undefined) {
    return { eligible: false, why: 'already pushed to Gmail (see drafts status)' };
  }
  if (speaker === null) return { eligible: false, why: 'the speaker no longer exists' };
  const delivery = chooseDelivery(speaker);
  if (message.channel !== 'email') {
    return {
      eligible: false,
      why: `drafted for manual:${message.channel}: you send it by hand, and a task says so`,
    };
  }
  if (delivery !== 'email') {
    return {
      eligible: false,
      why: `drafted for email, but the speaker has no email address on file now (delivery: ${delivery})`,
    };
  }
  const address = speaker.emails[0] ?? '';
  if (isReservedAddress(address)) {
    return {
      eligible: false,
      why: 'the address is on a reserved test domain (.invalid, .example, ...): seed data, not a speaker',
    };
  }
  if (message.body.trim() === '') return { eligible: false, why: 'it has no text' };
  return { eligible: true, to: { name: speaker.name, address } };
}

/**
 * May a draft be addressed to `address`? The SAME checks whatever the address came from: the speaker's record
 * (a message of our own) or an inbound message's Reply-To or From (a reply). An inbound header is written by
 * whoever sent that message, so it is not trusted for being there: anyone who gets a message into an admitted
 * thread would otherwise choose where the reply goes. It must be a real address (not a reserved test domain)
 * AND either one of the linked speaker's own addresses or on the contacts allow-list. Null when allowed;
 * otherwise why not.
 */
export function recipientRefusal(
  address: string,
  speaker: Pick<Speaker, 'emails'>,
  onContactsList: boolean,
): string | null {
  const a = address.trim().toLowerCase();
  if (a === '' || !a.includes('@')) return 'it is not an email address';
  if (isReservedAddress(a)) return 'it is on a reserved test domain (.invalid, .example, ...)';
  if (speaker.emails.some((e) => e.trim().toLowerCase() === a)) return null;
  if (onContactsList) return null;
  return "it is neither one of the speaker's own addresses nor on the contacts allow-list";
}
