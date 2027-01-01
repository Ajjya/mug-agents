import type { MessageChannel } from '../../domain/message.schema.js';
import type { Speaker, SpeakerHandleKind } from '../../domain/speaker.schema.js';

/**
 * How a speaker is reached, read from what we know about them NOW and never stored as a preference: an address
 * first, then a handle. It is the channel a recorded send is stored with (`speakers sent --speaker`).
 */
type Delivery = 'email' | `manual:${SpeakerHandleKind}` | 'no_contact';

/** First handle wins, in this order. */
const HANDLE_ORDER: readonly SpeakerHandleKind[] = ['linkedin', 'whatsapp', 'other'];

/** Pure. */
export function chooseDelivery(speaker: Pick<Speaker, 'emails' | 'handles'>): Delivery {
  if (speaker.emails.length > 0) return 'email';
  const handle = HANDLE_ORDER.find((h) => Boolean(speaker.handles[h]?.trim()));
  return handle ? `manual:${handle}` : 'no_contact';
}

/** The message channel a delivery stores; `no_contact` has none. */
export function channelOf(delivery: Delivery): MessageChannel | null {
  if (delivery === 'email') return 'email';
  return delivery === 'no_contact' ? null : (delivery.slice('manual:'.length) as MessageChannel);
}
