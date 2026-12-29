import { z } from 'zod';

/**
 * The ONE check a speaker's address passes, whichever of the two ways it arrives (see SpeakerInputSchema.emails):
 * seeded (typed by the organiser in a seed file) or adopted (`inbox link --adopt-address`, from the sender of a
 * message that came from that person). Normalisation is the inbox's own (src/inbox/address.ts parses a sender
 * with the same schema): trimmed, a valid address, lower-cased.
 */

/** RFC 2606 / 6761 names: mail to them goes nowhere, so an address on one is seed or test data, not a person's. */
const RESERVED = /(?:^|\.)(?:invalid|test|example|localhost)$|(?:^|\.)example\.(?:com|net|org)$/i;

export const isReservedAddress = (address: string): boolean =>
  RESERVED.test(address.split('@').at(-1) ?? '');

/** Exactly the inbox's normalisation of a sender address (AddressSchema.address in inbox.schema.ts). */
const ADDRESS = z.email().toLowerCase();

export type AddressCheck = { ok: true; address: string } | { ok: false; why: string };

/**
 * `allowReserved`: adopt-address keeps its historical behaviour and accepts any address a real message came
 * from; a SEEDED address on a reserved domain is a typo or test data, and is refused.
 */
export function checkSpeakerAddress(
  raw: string,
  options: { allowReserved?: boolean } = {},
): AddressCheck {
  const parsed = ADDRESS.safeParse(raw.trim());
  if (!parsed.success) return { ok: false, why: 'it is not a valid email address' };
  if (!options.allowReserved && isReservedAddress(parsed.data)) {
    return { ok: false, why: 'it is on a reserved domain (.invalid, .example, .test, .localhost)' };
  }
  return { ok: true, address: parsed.data };
}
