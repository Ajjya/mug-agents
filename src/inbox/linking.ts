import { declareWrite } from '../record/provenance.js';
import type { InboundMessage } from '../domain/inbox.schema.js';
import type { Speaker } from '../domain/speaker.schema.js';
import type { SpeakersRepository } from '../repositories/speakers.repository.js';
import type { ContactsRepository, InboundMessagesRepository } from './repositories.js';
import { fromOtherMembers } from './thread-resolution.js';

/**
 * Linking is deterministic, in code, with no model (spec 7.2):
 *  1. the sender's address matches a speaker's email or a contact's address -> link;
 *  2. otherwise the other messages of its thread are linked to exactly ONE speaker or organisation -> inherit it.
 *     Thread inheritance is the shared, per-thread resolution (src/inbox/thread-resolution.ts), the same one the
 *     event rules use: it does not depend on the order messages are looked at. Two different links in one thread
 *     inherit nothing (a wrong person's record is worse than none);
 *  3. otherwise `unlinked`, and it waits for a human (`inbox link`).
 * A fuzzy NAME match is deliberately not a link: two people share a name eventually, and a wrong link
 * puts someone's mail on another person's record.
 */

export interface LinkResult {
  linkState: 'auto' | 'unlinked';
  speakerId?: string;
  organisationId?: string;
  /** Set only when the event is certain. */
  eventId?: string;
  /**
   * The events whose `lastInboundAt` this message moves. When the speaker is in several active events
   * and the thread does not say which, ALL of them: pausing a chase too widely is a nuisance, chasing
   * someone who has written back is the worst failure this system can produce.
   */
  eventIds: string[];
  via?: 'address' | 'thread';
  /** Unlinked because the thread is linked to two or more different speakers or organisations. */
  threadDisagrees?: boolean;
}

export interface LinkDeps {
  speakers: SpeakersRepository;
  contacts: ContactsRepository;
  inbound: InboundMessagesRepository;
}

/** Who a message is linked to: a speaker, an organisation, or both. */
export interface SenderLink {
  speakerId?: string;
  organisationId?: string;
}

export const senderLinkKey = (l: SenderLink): string =>
  `${l.speakerId ?? ''}|${l.organisationId ?? ''}`;

/** A stored message's own sender link, if it has one. */
export function storedSenderLink(
  m: Pick<InboundMessage, 'linkedSpeakerId' | 'linkedOrganisationId'>,
): SenderLink | undefined {
  if (m.linkedSpeakerId === undefined && m.linkedOrganisationId === undefined) return undefined;
  return {
    ...(m.linkedSpeakerId ? { speakerId: m.linkedSpeakerId } : {}),
    ...(m.linkedOrganisationId ? { organisationId: m.linkedOrganisationId } : {}),
  };
}

/** Events a speaker is still in play for (anything but thanked). */
export function activeEventIds(speaker: Pick<Speaker, 'perEvent'>): string[] {
  return speaker.perEvent.filter((p) => p.status !== 'thanked').map((p) => p.eventId);
}

/** Rule 1: the sender's address against speakers and contacts. */
export async function addressLink(
  fromAddress: string,
  deps: Pick<LinkDeps, 'speakers' | 'contacts'>,
): Promise<SenderLink | undefined> {
  const [speakerByEmail, contact] = await Promise.all([
    deps.speakers.findByEmail(fromAddress),
    deps.contacts.findByAddress(fromAddress),
  ]);
  const speakerId = speakerByEmail?._id ?? contact?.speakerId;
  const organisationId = contact?.organisationId;
  if (!speakerId && !organisationId) return undefined;
  return { ...(speakerId ? { speakerId } : {}), ...(organisationId ? { organisationId } : {}) };
}

/**
 * The decision, given what the sender's address says (`own`), what the OTHER messages of the thread are linked to
 * (`threadLinks`, `threadEvents`, from fromOtherMembers), and the speaker it lands on. Pure.
 */
export function decideSenderLink(input: {
  own: SenderLink | undefined;
  threadLinks: readonly SenderLink[];
  threadEvents: readonly string[];
  speaker?: Pick<Speaker, 'perEvent'>;
}): LinkResult {
  let link = input.own;
  let via: LinkResult['via'] = link ? 'address' : undefined;
  if (!link) {
    if (input.threadLinks.length > 1)
      return { linkState: 'unlinked', eventIds: [], threadDisagrees: true };
    link = input.threadLinks[0];
    via = link ? 'thread' : undefined;
  }
  if (!link) return { linkState: 'unlinked', eventIds: [] };
  // The thread says which event only when it names exactly one.
  const threadEvent = input.threadEvents.length === 1 ? input.threadEvents[0] : undefined;
  let eventId: string | undefined;
  let eventIds: string[] = [];
  if (link.speakerId) {
    const active = input.speaker ? activeEventIds(input.speaker) : [];
    if (threadEvent && active.includes(threadEvent)) eventId = threadEvent;
    else if (active.length === 1) eventId = active[0];
    eventIds = eventId ? [eventId] : active;
  } else if (threadEvent) {
    eventId = threadEvent;
  }
  return {
    linkState: 'auto',
    ...(link.speakerId ? { speakerId: link.speakerId } : {}),
    ...(link.organisationId ? { organisationId: link.organisationId } : {}),
    ...(eventId ? { eventId } : {}),
    eventIds,
    ...(via ? { via } : {}),
  };
}

/** The id the message being polled has among its stored thread-mates. */
const INCOMING = '(incoming)';

/** One new message at poll time: its address, then its STORED thread, through the shared thread resolution. */
export async function resolveLink(
  input: { fromAddress: string; threadId: string },
  deps: LinkDeps,
): Promise<LinkResult> {
  const own = await addressLink(input.fromAddress, deps);
  const thread = await deps.inbound.findByThreadId(input.threadId);
  const members = [
    ...thread.map((m) => ({ id: m._id, threadId: input.threadId, stored: m })),
    { id: INCOMING, threadId: input.threadId, stored: undefined },
  ];
  const links = fromOtherMembers(
    members.map((m) => {
      const said = m.stored ? storedSenderLink(m.stored) : own;
      return { id: m.id, threadId: m.threadId, says: said ? [said] : [] };
    }),
    senderLinkKey,
  );
  const events = fromOtherMembers(
    members.map((m) => ({
      id: m.id,
      threadId: m.threadId,
      says: m.stored?.linkedEventId ? [m.stored.linkedEventId] : [],
    })),
    (e) => e,
  );
  const threadLinks = links.get(INCOMING) ?? [];
  const speakerId =
    own?.speakerId ?? (threadLinks.length === 1 ? threadLinks[0]?.speakerId : undefined);
  const speaker = speakerId ? await deps.speakers.findById(speakerId) : null;
  return decideSenderLink({
    own,
    threadLinks,
    threadEvents: events.get(INCOMING) ?? [],
    ...(speaker ? { speaker } : {}),
  });
}

/**
 * Sets `lastInboundAt` (to the message's own received time, never later than what is already there)
 * on the given events of a speaker, and writes NOTHING else: not the status, not `updatedAt`, not any
 * identity field. Idempotent. A no-op when nothing would change.
 */
export async function recordInbound(
  speakers: SpeakersRepository,
  speakerId: string,
  eventIds: readonly string[],
  receivedAt: string,
): Promise<boolean> {
  const wanted = new Set(eventIds.map((e) => e.toLowerCase()));
  const needs = (p: Speaker['perEvent'][number]): boolean =>
    wanted.has(p.eventId.toLowerCase()) &&
    (p.lastInboundAt === undefined || p.lastInboundAt < receivedAt);
  const current = await speakers.findById(speakerId);
  if (!current?.perEvent.some(needs)) return false;
  // M8: the linker's own write, whoever ran the pass (speakers are in the ledger).
  await declareWrite({ via: 'agent', source: { kind: 'agent', name: 'inbox linker' } }, () =>
    speakers.updateWithRetry(speakerId, (s) => ({
      perEvent: s.perEvent.map((p) => (needs(p) ? { ...p, lastInboundAt: receivedAt } : p)),
    })),
  );
  return true;
}
