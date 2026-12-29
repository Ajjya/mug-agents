import type { SpeakerStatus } from '../../domain/speaker.schema.js';
import type { ChasePolicy, PipelineInput, Redraft } from './decide.js';
import type { Event, EventSpeaker } from '../../domain/event.schema.js';
import type { LoadedPipeline } from './speakers.store.js';

/** This speaker's talk on the event record, if there is one. */
const talkOf = (event: Event, speakerId: string): EventSpeaker | undefined =>
  event.speakers?.find((t) => t.speakerId.toLowerCase() === speakerId.toLowerCase());

/** A speaker's status for the event; `idea` if the entry is missing (cannot happen for a loaded one). */
export function statusFor(
  speaker: LoadedPipeline['speakers'][number],
  eventId: string,
): SpeakerStatus {
  return (
    speaker.perEvent.find((e) => e.eventId.toLowerCase() === eventId.toLowerCase())?.status ??
    'idea'
  );
}

function sinceOf(
  speaker: LoadedPipeline['speakers'][number],
  eventId: string,
): { statusSince: string } | Record<string, never> {
  const at = speaker.perEvent.find(
    (e) => e.eventId.toLowerCase() === eventId.toLowerCase(),
  )?.updatedAt;
  return at ? { statusSince: at } : {};
}

function inboundOf(
  speaker: LoadedPipeline['speakers'][number],
  eventId: string,
): { lastInboundAt: string } | Record<string, never> {
  const at = speaker.perEvent.find(
    (e) => e.eventId.toLowerCase() === eventId.toLowerCase(),
  )?.lastInboundAt;
  return at ? { lastInboundAt: at } : {};
}

/**
 * The one mapping from stored documents to decideActions' input. `speakers run` (the graph) and
 * `speakers list` both use it, so what the table shows and what a run does cannot drift apart.
 */
export function pipelineInput(
  p: LoadedPipeline,
  now: Date,
  policy: ChasePolicy,
  redraft: readonly Redraft[] = [],
): PipelineInput {
  return {
    now,
    redraft,
    eventDate: p.event.date,
    policy,
    speakers: p.speakers.map((s) => ({
      id: s._id,
      name: s.name,
      status: statusFor(s, p.event._id),
      ...sinceOf(s, p.event._id),
      ...inboundOf(s, p.event._id),
      hasPriorSent: p.priorSent.includes(s._id),
      // What is chased is what gets published: the event's own "About the author" and photo for this talk (M5).
      hasBio: Boolean(talkOf(p.event, s._id)?.aboutTheAuthor),
      hasPhoto: Boolean(talkOf(p.event, s._id)?.photo),
    })),
    messages: p.messages.map((m) => ({
      id: m._id,
      speakerId: m.speakerId,
      kind: m.kind,
      round: m.round,
      status: m.status,
      ...(m.sentAt ? { sentAt: m.sentAt } : {}),
      ...(m.rejectedAt ? { rejectedAt: m.rejectedAt } : {}),
    })),
  };
}
