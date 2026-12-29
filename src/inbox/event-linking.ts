import type { Event } from '../domain/event.schema.js';
import { bodyHasToken, isLinkable, subjectHasAlias } from '../domain/event-identity.js';
import type { EventLinkedBy, EventUnlinkedReason } from '../domain/inbox.schema.js';
import { fromOtherMembers } from './thread-resolution.js';

/**
 * M4d: linking a message to an EVENT, deterministic, in code, with no model and no guess (no date proximity, no
 * "the one active event"). The rules, in strict precedence:
 *
 *  1. manual      a human linked it (`inbox link --event`). Never overwritten; nor is any link already stored.
 *  2. thread      another message of the same thread is linked to (or names) an event.
 *  3. external_id one of an event's `externalIds` appears in the body as a bare token.
 *  4. alias       one of an event's `aliases` appears in the subject (whitespace collapsed, case ignored).
 *  5. otherwise   unlinked: a normal outcome, not a failure.
 *
 * A message is linked only when every rule that speaks names the SAME event. Two events anywhere (two linked
 * messages in the thread that disagree, a thread that says one event and the message's own id or alias another,
 * an alias of each event in one subject) means no link, and the message is reported with every candidate. A wrong
 * event is worse than none: it would give a task a deadline counted from the wrong date.
 *
 * The whole decision is a function of what is stored, so a second run over its own output changes nothing.
 */

export type EventLinkRule = 'thread' | 'external_id' | 'alias';

export interface EventLinkMessage {
  id: string;
  threadId: string;
  subject: string;
  /** The stored body (external ids are searched here). */
  body: string;
  /** Set when the message is already linked to an event: by a human, by its sender, or by an earlier run. */
  linkedEventId?: string;
  eventLinkedBy?: EventLinkedBy;
}

export type LinkableEvent = Pick<Event, '_id' | 'title' | 'phase' | 'aliases' | 'externalIds'>;

export interface Candidate {
  eventId: string;
  rule: EventLinkRule;
}

export type EventDecision =
  /** Already linked (rule 1, or an earlier link): left exactly as it is. */
  | { kind: 'kept'; eventId: string; manual: boolean }
  | { kind: 'link'; eventId: string; rule: EventLinkRule }
  | {
      kind: 'ambiguous';
      reason: Exclude<EventUnlinkedReason, 'no_candidate'>;
      candidates: Candidate[];
    }
  | { kind: 'none'; reason: 'no_candidate' };

export interface EventLinkPlan {
  decisions: Map<string, EventDecision>;
  /** For every linkable event, how many messages' subjects each alias matches (all messages, linked or not). */
  aliasHits: { eventId: string; alias: string; messages: number }[];
  externalIdHits: { eventId: string; externalId: string; messages: number }[];
}

/** The events a message names by itself (rules 3 and 4), with the strongest rule for each. */
function ownEvidence(
  m: EventLinkMessage,
  events: readonly LinkableEvent[],
): Map<string, EventLinkRule> {
  const found = new Map<string, EventLinkRule>();
  for (const e of events) {
    if ((e.externalIds ?? []).some((t) => bodyHasToken(m.body, t))) found.set(e._id, 'external_id');
    else if ((e.aliases ?? []).some((a) => subjectHasAlias(m.subject, a)))
      found.set(e._id, 'alias');
  }
  return found;
}

export function planEventLinks(
  messages: readonly EventLinkMessage[],
  allEvents: readonly LinkableEvent[],
): EventLinkPlan {
  const events = allEvents.filter(isLinkable);
  const evidence = new Map<string, Map<string, EventLinkRule>>();
  for (const m of messages) evidence.set(m.id, ownEvidence(m, events));

  // What each message says about its thread: a stored link, else its own evidence (every candidate, so a message
  // that names two events makes its thread disagree rather than quietly picking one). Resolved per thread.
  const fromThread = fromOtherMembers(
    messages.map((m) => ({
      id: m.id,
      threadId: m.threadId,
      says:
        m.linkedEventId !== undefined ? [m.linkedEventId] : [...(evidence.get(m.id)?.keys() ?? [])],
    })),
    (eventId) => eventId,
  );

  const decisions = new Map<string, EventDecision>();
  for (const m of messages) {
    if (m.linkedEventId !== undefined) {
      decisions.set(m.id, {
        kind: 'kept',
        eventId: m.linkedEventId,
        manual: m.eventLinkedBy === 'manual',
      });
      continue;
    }
    const candidates = new Map<string, EventLinkRule>();
    for (const id of fromThread.get(m.id) ?? []) candidates.set(id, 'thread');
    for (const [id, rule] of evidence.get(m.id) ?? [])
      if (!candidates.has(id)) candidates.set(id, rule);
    if (candidates.size === 0) decisions.set(m.id, { kind: 'none', reason: 'no_candidate' });
    else if (candidates.size > 1) {
      const list = [...candidates].map(([eventId, rule]) => ({ eventId, rule }));
      decisions.set(m.id, {
        kind: 'ambiguous',
        // Its own words name two events, or its thread is part of the disagreement.
        reason: list.some((c) => c.rule === 'thread')
          ? 'ambiguous_thread_mention'
          : 'ambiguous_two_events',
        candidates: list,
      });
    } else {
      const [eventId, rule] = [...candidates][0] as [string, EventLinkRule];
      decisions.set(m.id, { kind: 'link', eventId, rule });
    }
  }

  const aliasHits = events.flatMap((e) =>
    (e.aliases ?? []).map((alias) => ({
      eventId: e._id,
      alias,
      messages: messages.filter((m) => subjectHasAlias(m.subject, alias)).length,
    })),
  );
  const externalIdHits = events.flatMap((e) =>
    (e.externalIds ?? []).map((externalId) => ({
      eventId: e._id,
      externalId,
      messages: messages.filter((m) => bodyHasToken(m.body, externalId)).length,
    })),
  );
  return { decisions, aliasHits, externalIdHits };
}
