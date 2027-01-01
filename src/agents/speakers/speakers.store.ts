import { currentDeclaration, declareWrite } from '../../record/provenance.js';
import type { Event } from '../../domain/event.schema.js';
import {
  type Message,
  type MessageChannel,
  type MessageKind,
  isRecordedOutside,
  messageIdempotencyKey,
  recordedBy,
} from '../../domain/message.schema.js';
import type { Speaker, SpeakerStatus } from '../../domain/speaker.schema.js';
import { DuplicateKeyError } from '../../repositories/base.repository.js';
import type { EventsRepository } from '../../repositories/events.repository.js';
import type { MessagesRepository } from '../../repositories/messages.repository.js';
import type { SpeakersRepository } from '../../repositories/speakers.repository.js';
import { EventNotFoundError, allPages } from '../planner/plan-persistence.js';
import { channelOf, chooseDelivery } from './delivery.js';
import { assertTransition } from './transitions.js';

export class SpeakerNotFoundError extends Error {
  constructor(public readonly ref: string) {
    super(
      `No speaker "${ref}": give a speaker id (24 hex characters) or a seeded handle such as "ana-ferreira".`,
    );
    this.name = 'SpeakerNotFoundError';
  }
}

export class SpeakerNotInEventError extends Error {
  constructor(
    public readonly speakerId: string,
    public readonly eventId: string,
  ) {
    super(`Speaker ${speakerId} has no pipeline entry for event ${eventId}`);
    this.name = 'SpeakerNotInEventError';
  }
}

export class MessageNotFoundError extends Error {
  constructor(public readonly messageId: string) {
    super(`No message with id ${messageId}`);
    this.name = 'MessageNotFoundError';
  }
}

export class MessageNotSendableError extends Error {
  constructor(
    public readonly messageId: string,
    reason: string,
  ) {
    super(`Message ${messageId} cannot be marked sent: ${reason}`);
    this.name = 'MessageNotSendableError';
  }
}

export interface LoadedPipeline {
  event: Event;
  speakers: Speaker[];
  messages: Message[];
}

/**
 * Everything the `speakers` commands read and write. It WRITES only `messages` (a send, recorded) and
 * `speakers.perEvent[]`: never a speaker (no insert, no name/email/bio/photo), never an event.
 */
export class SpeakerPipelineStore {
  constructor(
    private readonly events: EventsRepository,
    private readonly speakers: SpeakersRepository,
    private readonly messages: MessagesRepository,
  ) {}

  async mustFindEvent(eventId: string): Promise<Event> {
    const event = await this.events.findById(eventId);
    if (!event) throw new EventNotFoundError(eventId);
    return event;
  }

  async load(eventId: string): Promise<LoadedPipeline> {
    const event = await this.mustFindEvent(eventId);
    const speakers = await allPages((after) =>
      this.speakers.findByEventId(event._id, { limit: 200, ...(after ? { after } : {}) }),
    );
    return { event, speakers, messages: await this.eventMessages(event._id) };
  }

  async eventMessages(eventId: string): Promise<Message[]> {
    return await allPages((after) =>
      this.messages.findByEventId(eventId, { limit: 200, ...(after ? { after } : {}) }),
    );
  }

  async findMessage(messageId: string): Promise<Message> {
    const m = await this.messages.findById(messageId);
    if (!m) throw new MessageNotFoundError(messageId);
    return m;
  }

  async findSpeaker(speakerId: string): Promise<Speaker | null> {
    return await this.speakers.findById(speakerId);
  }

  /**
   * A human says a draft went out. Only a draft or an approved message can be sent, and a draft that
   * needs approval must be approved first. Sending an invitation moves the speaker idea -> invited;
   * sending a thank-you moves slides_received -> thanked (through the transition guard).
   */
  async markSent(messageId: string, sentBy: string, now: Date): Promise<Message> {
    const m = await this.findMessage(messageId);
    let sent = m;
    if (m.status !== 'sent') {
      if (m.status === 'draft' && m.needsApproval) {
        throw new MessageNotSendableError(
          messageId,
          'it was never approved, and nothing approves a message any more',
        );
      }
      if (m.status !== 'draft' && m.status !== 'approved') {
        throw new MessageNotSendableError(messageId, `it is ${m.status}`);
      }
      sent =
        (await this.messages.updateWithRetry(messageId, (doc) => {
          if (doc.status !== 'draft' && doc.status !== 'approved') {
            throw new MessageNotSendableError(messageId, `it is ${doc.status}`);
          }
          return { status: 'sent', sentAt: now.toISOString(), sentBy };
        })) ?? m;
    }
    // Also on a repeated `sent`: if a crash came between the two writes, this finishes the job. It
    // applies only while the status is unchanged since the send, so a later human change (a speaker
    // parked back to idea) is never undone.
    if (sent.sentAt)
      await this.followStatus(m.kind, m.speakerId, m.eventId, sent.sentAt, now, false);
    return sent;
  }

  /** The status step a sent message implies: invitation idea -> invited, thank-you -> thanked. */
  private async followStatus(
    kind: MessageKind,
    speakerId: string,
    eventId: string,
    sentAt: string,
    now: Date,
    explicit: boolean,
  ): Promise<void> {
    const follow: Partial<Record<MessageKind, [SpeakerStatus, SpeakerStatus]>> = {
      invitation: ['idea', 'invited'],
      thank_you: ['slides_received', 'thanked'],
    };
    const step = follow[kind];
    if (!step) return;
    const entry = await this.entry(speakerId, eventId);
    // An explicit human record ("I sent it on 25 Oct") is the latest word, whatever its date; a
    // repeated `sent` only completes a send, so it must not undo a status change made since.
    if (entry.status === step[0] && (explicit || entry.updatedAt <= sentAt)) {
      await this.setStatus(speakerId, eventId, step[1], now);
    }
  }

  /**
   * A send done outside this system, recorded afterwards: creates a message already `sent`, with no
   * text and `sentBy` marking it as recorded.
   * Idempotent: with an explicit round the natural key makes a second call a no-op; without one, a
   * recorded send of the same kind on the same day is the same send.
   */
  async recordSent(
    input: {
      eventId: string;
      speakerId: string;
      kind: MessageKind;
      sentAt: string;
      by: string;
      round?: number;
      /** Where it was sent; default: how this speaker is reached now (a handle, else email). */
      channel?: MessageChannel;
    },
    now: Date,
  ): Promise<{ message: Message; created: boolean }> {
    await this.entry(input.speakerId, input.eventId); // the speaker must be in this event's pipeline
    const speaker = await this.speakers.findById(input.speakerId);
    const channel =
      input.channel ?? (speaker ? (channelOf(chooseDelivery(speaker)) ?? 'other') : 'email');
    const mine = (await this.eventMessages(input.eventId)).filter(
      (m) => m.speakerId.toLowerCase() === input.speakerId.toLowerCase() && m.kind === input.kind,
    );
    const day = input.sentAt.slice(0, 10);
    if (input.round === undefined) {
      const same = mine.find((m) => isRecordedOutside(m) && m.sentAt?.slice(0, 10) === day);
      if (same) return { message: same, created: false };
    }
    const pending = mine.find((m) => m.status === 'draft' || m.status === 'approved');
    if (pending) {
      throw new MessageNotSendableError(
        pending._id,
        `a ${input.kind} draft (round ${String(pending.round)}, ${pending.status}) already exists for this speaker: mark that one with "speakers sent ${pending._id}" instead of recording a second`,
      );
    }
    const round = input.round ?? Math.max(0, ...mine.map((m) => m.round)) + 1;
    const idempotencyKey = messageIdempotencyKey(input.eventId, input.speakerId, input.kind, round);
    const existing = await this.messages.findByIdempotencyKey(idempotencyKey);
    if (existing) return { message: existing, created: false };
    let message: Message;
    try {
      message = await this.messages.insert({
        eventId: input.eventId,
        speakerId: input.speakerId,
        kind: input.kind,
        channel,
        round,
        subject: '(sent outside this system)',
        body: '',
        facts: {},
        reason: 'recorded as sent outside this system',
        needsApproval: false,
        status: 'sent',
        idempotencyKey,
        sentAt: input.sentAt,
        sentBy: recordedBy(input.by),
      });
    } catch (err) {
      if (!(err instanceof DuplicateKeyError)) throw err;
      const raced = await this.messages.findByIdempotencyKey(idempotencyKey);
      if (!raced) throw err;
      return { message: raced, created: false };
    }
    await this.followStatus(input.kind, input.speakerId, input.eventId, input.sentAt, now, true);
    return { message, created: true };
  }

  private async entry(
    speakerId: string,
    eventId: string,
  ): Promise<{ status: SpeakerStatus; updatedAt: string }> {
    const s = await this.speakers.findById(speakerId);
    const entry = s?.perEvent.find((p) => p.eventId.toLowerCase() === eventId.toLowerCase());
    if (!entry) throw new SpeakerNotInEventError(speakerId, eventId);
    return entry;
  }

  async currentStatus(speakerId: string, eventId: string): Promise<SpeakerStatus> {
    return (await this.entry(speakerId, eventId)).status;
  }

  /** A speaker by id (24 hex characters) or by seeded handle. Null when there is none. */
  async resolveSpeaker(ref: string): Promise<Speaker | null> {
    const r = ref.trim();
    if (/^[0-9a-f]{24}$/i.test(r)) return await this.speakers.findById(r);
    return await this.speakers.findByHandle(r.toLowerCase());
  }

  /** An event by id; an id that cannot exist is "not found", not a validation error. */
  private async findEvent(ref: string): Promise<Event> {
    if (!/^[0-9a-f]{24}$/i.test(ref.trim())) throw new EventNotFoundError(ref);
    return await this.mustFindEvent(ref.trim());
  }

  /**
   * Starts speakers in an event's pipeline: creates each one's `perEvent` entry (default `idea`). A human act
   * (`speakers add`). Idempotent: a speaker who already has an entry is
   * reported as existing and left exactly as they are. All-or-nothing on references: an unknown event or
   * speaker refuses the whole call before anything is written.
   */
  async addToEvent(
    refs: readonly string[],
    eventId: string,
    status: SpeakerStatus,
    now: Date,
  ): Promise<{ added: Speaker[]; existed: { speaker: Speaker; status: SpeakerStatus }[] }> {
    const event = await this.findEvent(eventId);
    const resolved: Speaker[] = [];
    const unknown: string[] = [];
    for (const ref of refs) {
      const sp = await this.resolveSpeaker(ref);
      if (sp) resolved.push(sp);
      else unknown.push(ref);
    }
    if (unknown.length > 0) throw new SpeakerNotFoundError(unknown.join('", "'));
    const added: Speaker[] = [];
    const existed: { speaker: Speaker; status: SpeakerStatus }[] = [];
    const seen = new Set<string>();
    for (const sp of resolved) {
      if (seen.has(sp._id)) continue;
      seen.add(sp._id);
      let already: SpeakerStatus | undefined;
      const updated = await asSpeakersAgent(() =>
        this.speakers.updateWithRetry(sp._id, (s) => {
          // Re-checked inside the retry: a concurrent add is the same add.
          const current = s.perEvent.find(
            (p) => p.eventId.toLowerCase() === event._id.toLowerCase(),
          );
          if (current) {
            already = current.status;
            return { perEvent: s.perEvent };
          }
          already = undefined;
          return {
            perEvent: [...s.perEvent, { eventId: event._id, status, updatedAt: now.toISOString() }],
          };
        }),
      );
      if (already !== undefined) existed.push({ speaker: updated ?? sp, status: already });
      else added.push(updated ?? sp);
    }
    return { added, existed };
  }

  /**
   * Takes a speaker out of an event's pipeline WITHOUT deleting anything (the no-delete policy): the entry's
   * status becomes `declined`, with the reason. Goes through the same transition guard as any status change,
   * so a speaker already past the point of declining (slides received, thanked) is refused, not erased.
   */
  async removeFromEvent(
    ref: string,
    eventId: string,
    reason: string,
    now: Date,
  ): Promise<{ speaker: Speaker; from: SpeakerStatus; alreadyDeclined: boolean }> {
    const event = await this.findEvent(eventId);
    const sp = await this.resolveSpeaker(ref);
    if (!sp) throw new SpeakerNotFoundError(ref);
    const entry = sp.perEvent.find((p) => p.eventId.toLowerCase() === event._id.toLowerCase());
    if (!entry) throw new SpeakerNotInEventError(sp._id, event._id);
    if (entry.status === 'declined')
      return { speaker: sp, from: 'declined', alreadyDeclined: true };
    const { from } = await this.setStatus(sp._id, event._id, 'declined', now, reason);
    return { speaker: sp, from, alreadyDeclined: false };
  }

  /** The only status write. Patches `perEvent` and nothing else on the speaker. */
  async setStatus(
    speakerId: string,
    eventId: string,
    to: SpeakerStatus,
    now: Date,
    /** Why, when a human gave a reason. A status change without one clears an older reason. */
    reason?: string,
  ): Promise<{ from: SpeakerStatus; to: SpeakerStatus }> {
    let from: SpeakerStatus | undefined;
    const updated = await asSpeakersAgent(() =>
      this.speakers.updateWithRetry(speakerId, (s) => {
        const entry = s.perEvent.find((p) => p.eventId.toLowerCase() === eventId.toLowerCase());
        if (!entry) throw new SpeakerNotInEventError(speakerId, eventId);
        assertTransition(entry.status, to);
        from = entry.status;
        return {
          perEvent: s.perEvent.map((p) => {
            if (p !== entry) return p;
            const next: typeof p = { ...p, status: to, updatedAt: now.toISOString() };
            if (reason) next.statusReason = reason;
            else delete next.statusReason;
            return next;
          }),
        };
      }),
    );
    if (!updated || from === undefined) throw new SpeakerNotInEventError(speakerId, eventId);
    return { from, to };
  }
}

/**
 * M8: speakers are in the ledger, so every write declares itself. The Speakers agent's own writes (a status its
 * messages move, a speaker added to a pipeline) are the agent's; a command the organiser typed (`speakers add`,
 * `speakers remove`, `approvals`) declares itself around them, and that wins.
 */
function asSpeakersAgent<T>(fn: () => Promise<T>): Promise<T> {
  return currentDeclaration()
    ? fn()
    : declareWrite({ via: 'agent', source: { kind: 'agent', name: 'Speakers agent' } }, fn);
}
