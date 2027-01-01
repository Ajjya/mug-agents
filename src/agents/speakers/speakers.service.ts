import { type Message, type MessageKind, isRecordedOutside } from '../../domain/message.schema.js';
import type { Speaker, SpeakerStatus } from '../../domain/speaker.schema.js';
import type { SpeakerPipelineStore } from './speakers.store.js';

/** A message in the event's pipeline, as `list` shows it. */
interface MessageRow {
  id: string;
  speakerId: string;
  speakerName: string;
  kind: MessageKind;
  round: number;
  status: Message['status'];
  needsApproval: boolean;
  /** When it was sent, else when it was drafted. */
  at: string;
  /** A send recorded outside the system: no text. */
  recorded: boolean;
}

/** What `list` hides unless asked: drafts that are no longer part of the work. */
const HIDDEN_BY_DEFAULT: readonly Message['status'][] = ['superseded', 'rejected'];

interface PipelineRow {
  speakerId: string;
  name: string;
  status: SpeakerStatus;
  lastSent?: { kind: string; at: string };
}

/** A speaker's status for the event; `idea` if the entry is missing (cannot happen for a loaded one). */
function statusFor(speaker: Speaker, eventId: string): SpeakerStatus {
  return (
    speaker.perEvent.find((e) => e.eventId.toLowerCase() === eventId.toLowerCase())?.status ??
    'idea'
  );
}

/**
 * The `speakers` commands. Nothing here calls a model, writes message text or works out who is due one: a human says
 * what happened (`sent`, `status`, `add`, `remove`), and `list` shows it.
 */
export class SpeakersService {
  constructor(private readonly store: SpeakerPipelineStore) {}

  /** The pipeline as a table: who is where, what was last sent. No writes. */
  async list(
    eventId: string,
    options: { all?: boolean } = {},
  ): Promise<{ rows: PipelineRow[]; messages: MessageRow[]; hidden: number }> {
    const p = await this.store.load(eventId);
    const rows = p.speakers.map((s): PipelineRow => {
      const sent = p.messages
        .filter((m) => m.speakerId === s._id && m.status === 'sent' && m.sentAt)
        .sort((a, b) => (a.sentAt ?? '').localeCompare(b.sentAt ?? ''))
        .at(-1);
      return {
        speakerId: s._id,
        name: s.name,
        status: statusFor(s, p.event._id),
        ...(sent?.sentAt ? { lastSent: { kind: sent.kind, at: sent.sentAt } } : {}),
      };
    });
    const shown = p.messages.filter((m) => options.all || !HIDDEN_BY_DEFAULT.includes(m.status));
    const messages = shown.map((m): MessageRow => ({
      id: m._id,
      speakerId: m.speakerId,
      speakerName: p.speakers.find((s) => s._id === m.speakerId)?.name ?? m.speakerId,
      kind: m.kind,
      round: m.round,
      status: m.status,
      needsApproval: m.needsApproval,
      at: m.sentAt ?? m.createdAt,
      recorded: isRecordedOutside(m),
    }));
    return { rows, messages, hidden: p.messages.length - shown.length };
  }

  /**
   * For `candidates --event`: the topic defaults to the event's theme (else its title), and who is
   * already in the event's pipeline, with their status, so a suggestion is not mistaken for news.
   */
  async candidateContext(
    eventId: string,
  ): Promise<{ topic: string; inPipeline: Map<string, SpeakerStatus> }> {
    const p = await this.store.load(eventId);
    return {
      topic: p.event.theme ?? p.event.title,
      inPipeline: new Map(p.speakers.map((s) => [s._id, statusFor(s, p.event._id)])),
    };
  }

  async show(messageId: string): Promise<{
    message: Message;
    speakerId: string;
    speakerName: string;
    emails: string[];
    handles: Speaker['handles'];
  }> {
    const message = await this.store.findMessage(messageId);
    const speaker = await this.store.findSpeaker(message.speakerId);
    return {
      message,
      speakerId: message.speakerId,
      speakerName: speaker?.name ?? message.speakerId,
      emails: speaker?.emails ?? [],
      handles: speaker?.handles ?? {},
    };
  }

  async sent(messageId: string, by: string, now: Date = new Date()): Promise<Message> {
    return await this.store.markSent(messageId, by, now);
  }

  /**
   * Records a send done outside this system (a message that is not a draft here). It is a message
   * already `sent`, with no text.
   */
  async recordSent(
    input: {
      eventId: string;
      speakerId: string;
      kind: MessageKind;
      /** `YYYY-MM-DD` or a full ISO instant; a date means noon UTC. Not in the future. */
      on: string;
      by: string;
      round?: number;
    },
    now: Date = new Date(),
  ): Promise<{ message: Message; created: boolean }> {
    const iso = /^\d{4}-\d{2}-\d{2}$/.test(input.on) ? `${input.on}T12:00:00.000Z` : input.on;
    const at = new Date(iso);
    if (Number.isNaN(at.getTime()))
      throw new RangeError(`--on must be an ISO date, got "${input.on}"`);
    if (at.getTime() > now.getTime() + 86_400_000)
      throw new RangeError(`--on ${input.on} is in the future: record a send that has happened`);
    return await this.store.recordSent({ ...input, sentAt: at.toISOString() }, now);
  }

  async setStatus(
    speakerId: string,
    eventId: string,
    to: SpeakerStatus,
    now: Date = new Date(),
  ): Promise<{ from: SpeakerStatus; to: SpeakerStatus }> {
    return await this.store.setStatus(speakerId, eventId, to, now);
  }

  /** Names for ids, so output can say who a line is about (an id the store cannot find maps to itself). */
  async speakerNames(ids: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const id of new Set(ids)) out.set(id, (await this.store.findSpeaker(id))?.name ?? id);
    return out;
  }

  /** Starts speakers in an event's pipeline (default status `idea`). Idempotent; see the store. */
  async addToEvent(
    refs: readonly string[],
    eventId: string,
    status: SpeakerStatus = 'idea',
    now: Date = new Date(),
  ) {
    return await this.store.addToEvent(refs, eventId, status, now);
  }

  /** NOT a delete: the entry becomes `declined`, with the reason. */
  async removeFromEvent(ref: string, eventId: string, reason: string, now: Date = new Date()) {
    return await this.store.removeFromEvent(ref, eventId, reason, now);
  }
}
