import type { DraftKind, MessageKind, MessageStatus } from '../../domain/message.schema.js';
import type { SpeakerStatus } from '../../domain/speaker.schema.js';

/**
 * decideActions: the speaker pipeline's decisions, as a pure function. No model, no I/O, no clock of
 * its own: `now` is an input. The model is only ever asked to word a message this function decided.
 *
 * Every rule is a row in {@link RULES}. Timing is in UTC calendar days relative to the event day.
 */

const DAY_MS = 86_400_000;

/**
 * The least notice any message gives, in days. A message is only drafted while its due date can be
 * at least this far ahead and still before the event day, so the last day to draft is
 * T-(MIN_NOTICE_DAYS + 1). After that, an item still missing becomes a task for a human.
 */
export const MIN_NOTICE_DAYS = 3;

export interface ChasePolicy {
  /** Sent chases of one kind per speaker per event before the agent stops and creates a task. */
  chaseMaxRounds: number;
  /** Days since the last SENT message of the thread before the next chase is due. */
  chaseMinIntervalDays: number;
  /** Drafts one run may produce, whatever the backlog. */
  maxDraftsPerRun: number;
}

export interface PipelineSpeaker {
  id: string;
  name: string;
  status: SpeakerStatus;
  /**
   * Any message of ours has been marked SENT to this speaker, for any event. Without one there is no conversation:
   * the agent drafts nothing for them (the first message is yours, by hand), whatever their status says.
   */
  hasPriorSent: boolean;
  /** When the status last changed (ISO). */
  statusSince?: string;
  /**
   * When mail from this speaker last arrived for this event (set by the inbox, any inbound message,
   * classified or not). A reply nobody has acted on pauses everything for the speaker: see
   * {@link unhandledReply}.
   */
  lastInboundAt?: string;
  /** The event's `speakers[].aboutTheAuthor` for this speaker is filled in. The agent never writes it; a human does. */
  hasBio: boolean;
  /** The event's `speakers[].photo` for this speaker is filled in (a file the organiser supplied). */
  hasPhoto: boolean;
}

/** A message already in the `messages` collection for this event. */
export interface PipelineMessage {
  id: string;
  speakerId: string;
  kind: MessageKind;
  round: number;
  status: MessageStatus;
  /** Set when a human marked it sent. Chases are measured from here and nowhere else. */
  sentAt?: string;
  /** When a human rejected it (the approval decision's timestamp). */
  rejectedAt?: string;
}

/** A human asked for a new round of a kind whose latest draft was rejected. */
export interface Redraft {
  speakerId: string;
  kind: DraftKind;
}

export interface PipelineInput {
  now: Date;
  /** The event's date (ISO). Without one nothing is scheduled. */
  eventDate: string | undefined;
  speakers: readonly PipelineSpeaker[];
  messages: readonly PipelineMessage[];
  policy: ChasePolicy;
  /**
   * Explicit re-draft requests (`speakers run --redraft`). Each goes through the same table and
   * guards as a scheduled action: it only applies where the kind applies to the speaker's status
   * today, and it never edits a stored draft; it earns a new round.
   */
  redraft?: readonly Redraft[];
}

export interface PlannedAction {
  speakerId: string;
  /** Never `invitation`: the agent does not write first messages. */
  kind: DraftKind;
  round: number;
  reason: string;
  /** The day it became due (YYYY-MM-DD). Oldest first when the per-run cap cuts the list. */
  dueOn: string;
}

/** At the chase limit: no message, a task for a human instead. */
export interface BlockedItem {
  speakerId: string;
  kind: DraftKind;
  roundsSent: number;
  /** `limit`: CHASE_MAX_ROUNDS chases sent. `no_time`: no further chase fits before the event. */
  why: 'limit' | 'no_time';
  reason: string;
}

/** An unsent draft that no longer applies (the speaker's status or data moved on). */
export interface SupersededItem {
  messageId: string;
  reason: string;
}

/** Why a kind that applies to a speaker produced nothing this run (for `speakers list`). */
export interface WaitingItem {
  speakerId: string;
  /** Absent for a speaker-level item (a reply arrived), present for one kind that is not due yet. */
  kind?: MessageKind;
  /** Due from this day, when it is a date that is not reached yet. */
  dueOn?: string;
  why: string;
}

/** An `idea` speaker at T-6w: a TASK for a human to write the first message. Never a draft. */
export interface OutreachItem {
  speakerId: string;
  /** The day it became due (YYYY-MM-DD). */
  dueOn: string;
  reason: string;
}

export interface Decision {
  actions: PlannedAction[];
  /** Speakers the human should reach out to (a task each, deduplicated per speaker and event). */
  outreach: OutreachItem[];
  /** Due, but over `maxDraftsPerRun`: they come up again on the next run. */
  deferred: PlannedAction[];
  blocked: BlockedItem[];
  supersede: SupersededItem[];
  waiting: WaitingItem[];
  notes: string[];
}

/**
 * The decision table (M3b spec §5.2, revised: the agent never writes the first message):
 *  - there is NO row for `idea`: first contact is a human act. An `idea` speaker at {@link OUTREACH_OFFSET_DAYS}
 *    becomes a TASK (`Decision.outreach`), never a draft. The pipeline the agent drives starts at `invited`,
 *    which the human sets after writing;
 *  - `invited` is chased with its own kind, `chase_reply`, so it does not use up abstract rounds;
 *  - bio/photo come from the event record (`speakers[].aboutTheAuthor` / `speakers[].photo`) and are chased in `confirmed` and
 *    `abstract_received`;
 *  - slides are chased from T-1w (spec: T-2d).
 * `from` is the first day (event day + offsetDays) the row can fire; pre-event rows stop on the event day.
 */
export const RULES = [
  { status: 'invited', kind: 'chase_reply', offsetDays: null, label: 'after your first message' },
  { status: 'confirmed', kind: 'chase_abstract', offsetDays: -28, label: 'T-4w' },
  { status: 'confirmed', kind: 'chase_bio', offsetDays: -21, label: 'T-3w' },
  { status: 'confirmed', kind: 'chase_photo', offsetDays: -21, label: 'T-3w' },
  { status: 'abstract_received', kind: 'chase_bio', offsetDays: -21, label: 'T-3w' },
  { status: 'abstract_received', kind: 'chase_photo', offsetDays: -21, label: 'T-3w' },
  { status: 'abstract_received', kind: 'chase_slides', offsetDays: -7, label: 'T-1w' },
  { status: 'slides_received', kind: 'thank_you', offsetDays: 1, label: 'T+1d' },
] as const satisfies readonly {
  status: SpeakerStatus;
  kind: DraftKind;
  offsetDays: number | null;
  label: string;
}[];

/** The day an `idea` speaker becomes a task for you to reach out: T-6w. */
export const OUTREACH_OFFSET_DAYS = -42;

export type Rule = (typeof RULES)[number];

/** Kinds that apply in a status (nothing for `declined` and `thanked`). */
export function kindsFor(status: SpeakerStatus): DraftKind[] {
  return RULES.filter((r) => r.status === status).map((r) => r.kind);
}

const utcDay = (d: Date): number => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
const ymd = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const daysBetween = (fromMs: number, toMs: number): number => Math.floor((toMs - fromMs) / DAY_MS);

const KIND_ORDER: readonly DraftKind[] = [
  'thank_you',
  'chase_slides',
  'chase_abstract',
  'chase_bio',
  'chase_photo',
  'chase_reply',
];

const PENDING: readonly MessageStatus[] = ['draft', 'approved'];

/**
 * A reply that nobody has acted on: it arrived AFTER the last thing we sent this speaker for the event
 * and AFTER the last status change. Acting means sending something (marked `sent`, recorded sends
 * included) or changing the status; either resumes the pipeline. A reply the machine did not
 * understand is still a reply, and chasing someone who has written back is the worst failure this
 * system can produce, so this does not depend on triage at all.
 */
export function unhandledReply(
  speaker: Pick<PipelineSpeaker, 'lastInboundAt' | 'statusSince'>,
  messages: readonly PipelineMessage[],
): boolean {
  if (speaker.lastInboundAt === undefined) return false;
  const lastSent = latestSent(messages)?.sentAt ?? '';
  const lastStatus = speaker.statusSince ?? '';
  return speaker.lastInboundAt > lastSent && speaker.lastInboundAt > lastStatus;
}

const latestSent = (msgs: readonly PipelineMessage[]): PipelineMessage | undefined =>
  msgs
    .filter((m) => m.status === 'sent' && m.sentAt !== undefined)
    .sort((a, b) => (a.sentAt ?? '').localeCompare(b.sentAt ?? ''))
    .at(-1);

/** A kind's data is already in: nothing to chase. */
function satisfied(speaker: PipelineSpeaker, kind: MessageKind): boolean {
  if (kind === 'chase_bio') return speaker.hasBio;
  if (kind === 'chase_photo') return speaker.hasPhoto;
  return false;
}

function redraftWhy(speaker: PipelineSpeaker, kind: DraftKind, input: PipelineInput): string {
  if (!kindsFor(speaker.status).includes(kind))
    return `${kind} does not apply while the speaker is ${speaker.status}.`;
  if (satisfied(speaker, kind)) return `${kind.replace('chase_', '')} is already on file.`;
  const latest = input.messages
    .filter((m) => m.speakerId === speaker.id && m.kind === kind)
    .sort((a, b) => a.round - b.round)
    .at(-1);
  if (latest === undefined) return `there is no ${kind} to redraft yet.`;
  if (latest.status !== 'rejected')
    return `the latest ${kind} (round ${String(latest.round)}) is ${latest.status}, not rejected: reject it first (npm run approvals), then redraft.`;
  return 'it is outside the draft window for this event.';
}

export function decideActions(input: PipelineInput): Decision {
  const { policy } = input;
  if (!Number.isInteger(policy.chaseMaxRounds) || policy.chaseMaxRounds < 1)
    throw new RangeError('chaseMaxRounds must be an integer >= 1');
  if (!Number.isInteger(policy.chaseMinIntervalDays) || policy.chaseMinIntervalDays < 1)
    throw new RangeError('chaseMinIntervalDays must be an integer >= 1');
  if (policy.maxDraftsPerRun < 0) throw new RangeError('maxDraftsPerRun must be >= 0');

  const out: Decision = {
    actions: [],
    outreach: [],
    deferred: [],
    blocked: [],
    supersede: [],
    waiting: [],
    notes: [],
  };
  const today = utcDay(input.now);
  const eventMs = input.eventDate === undefined ? Number.NaN : new Date(input.eventDate).getTime();
  const hasDate = !Number.isNaN(eventMs);
  const eventDay = hasDate ? utcDay(new Date(eventMs)) : Number.NaN;
  if (!hasDate) out.notes.push('The event has no date: nothing is scheduled until it has one.');

  const due: PlannedAction[] = [];
  const redrafts = input.redraft ?? [];
  const redraftUsed = new Set<Redraft>();
  const speakers = [...input.speakers].sort((a, b) => a.id.localeCompare(b.id));

  for (const speaker of speakers) {
    const mine = input.messages.filter((m) => m.speakerId === speaker.id);
    const applicable: readonly MessageKind[] = kindsFor(speaker.status).filter(
      (k) => !satisfied(speaker, k),
    );

    // Unsent drafts whose purpose is gone: the status moved on, the data arrived, or the event day
    // came (a pre-event message left "approved" would otherwise mean "send this now" forever).
    const eventCame = hasDate && today >= eventDay;
    for (const m of mine) {
      if (!PENDING.includes(m.status)) continue;
      const preEventGone = eventCame && m.kind !== 'thank_you';
      if (applicable.includes(m.kind) && !preEventGone) continue;
      out.supersede.push({
        messageId: m.id,
        reason: preEventGone
          ? 'the event day has come'
          : satisfied(speaker, m.kind)
            ? `${m.kind.replace('chase_', '')} is now on file`
            : `speaker is now ${speaker.status}`,
      });
    }
    if (!hasDate) continue;

    // A reply nobody has acted on pauses EVERYTHING for this speaker: no message of any kind, no
    // chase-limit task. Pending unsent chases are superseded so the send queue cannot
    // contain a message to someone who has just written back.
    if (unhandledReply(speaker, mine)) {
      for (const m of mine) {
        if (!PENDING.includes(m.status) || m.kind === 'thank_you') continue;
        if (!out.supersede.some((x) => x.messageId === m.id)) {
          out.supersede.push({ messageId: m.id, reason: 'a reply arrived: not sending this' });
        }
      }
      out.waiting.push({
        speakerId: speaker.id,
        why: `a reply arrived ${(speaker.lastInboundAt ?? '').slice(0, 10)} and needs your attention: nothing more is drafted for this speaker until you act (send something, or change their status)`,
      });
      continue;
    }
    const lastDraftDay = eventDay - (MIN_NOTICE_DAYS + 1) * DAY_MS;

    // The first message is a human act, never the agent's. An `idea` speaker becomes a TASK at T-6w.
    if (speaker.status === 'idea') {
      const from = eventDay + OUTREACH_OFFSET_DAYS * DAY_MS;
      if (today < from) {
        out.waiting.push({
          speakerId: speaker.id,
          why: `not before T-6w: then a task for you to reach out`,
          dueOn: ymd(from),
        });
      } else if (today > lastDraftDay) {
        out.waiting.push({
          speakerId: speaker.id,
          why: `too close to the event to reach out (${String(MIN_NOTICE_DAYS)} days' notice needed before ${ymd(eventDay)})`,
        });
      } else {
        out.outreach.push({
          speakerId: speaker.id,
          dueOn: ymd(from),
          reason: `status idea and T-6w reached (${ymd(from)}): write to them yourself, then set them to invited`,
        });
      }
      continue;
    }
    // STRUCTURAL: nothing is ever drafted for a speaker we have never sent anything to, whatever their
    // status says (set by hand, or imported). There is no conversation for the agent to continue.
    if (!speaker.hasPriorSent) {
      out.waiting.push({
        speakerId: speaker.id,
        why: `no message of ours has ever been sent to them: the conversation is yours to start (record it with "speakers sent --kind invitation"); nothing is drafted`,
      });
      continue;
    }

    for (const rule of RULES.filter((r) => r.status === speaker.status)) {
      const kind = rule.kind;
      if (satisfied(speaker, kind)) continue;
      const ofKind = mine.filter((m) => m.kind === kind);
      const wait = (why: string, dueOn?: string): void => {
        out.waiting.push({ speakerId: speaker.id, kind, why, ...(dueOn ? { dueOn } : {}) });
      };
      const pending = ofKind.find((m) => PENDING.includes(m.status));
      if (pending) {
        wait(`draft ${pending.id} (${pending.status}) has not been marked sent`);
        continue;
      }
      const latest = [...ofKind].sort((a, b) => a.round - b.round).at(-1);
      if (latest?.status === 'rejected') {
        // A rejection blocks the kind until a human acts: either a
        // status change after the rejection (a re-approach), or an explicit --redraft. Either earns
        // the next round; the rejected draft stays on record untouched.
        const asked = redrafts.find((r) => r.speakerId === speaker.id && r.kind === kind);
        const reset =
          speaker.statusSince !== undefined &&
          latest.rejectedAt !== undefined &&
          speaker.statusSince > latest.rejectedAt;
        if (asked) redraftUsed.add(asked);
        if (!asked && !reset) {
          wait(
            `round ${String(latest.round)} was rejected at review; nothing more of this kind until you act: change the speaker's status, or run with --redraft ${kind} --speaker ${speaker.id}`,
          );
          continue;
        }
      }
      const nextRound = (latest?.round ?? 0) + 1;
      const from = rule.offsetDays === null ? null : eventDay + rule.offsetDays * DAY_MS;

      // ---- the thank-you (one-off) ----
      if (kind === 'thank_you') {
        if (ofKind.some((m) => m.status === 'sent')) {
          wait('the thank-you was sent');
          continue;
        }
        if (from !== null && today < from) {
          wait(`not before ${rule.label}`, ymd(from));
          continue;
        }
        due.push({
          speakerId: speaker.id,
          kind,
          round: nextRound,
          dueOn: ymd(from ?? today),
          reason: `slides received and the event is over (${rule.label}, ${ymd(from ?? today)})`,
        });
        continue;
      }

      // ---- chases ----
      if (today > eventDay) {
        wait('the event is over: no chases, no tasks');
        continue;
      }
      if (from !== null && today < from) {
        wait(`not before ${rule.label}`, ymd(from));
        continue;
      }
      let anchor: PipelineMessage | undefined;
      if (kind === 'chase_reply') {
        // A chase follows YOUR first message, recorded as sent (`speakers sent --kind invitation`); with
        // nothing recorded for this event there is nothing to measure from and nothing is chased.
        const invitationSent = mine.some((m) => m.kind === 'invitation' && m.status === 'sent');
        if (!invitationSent) {
          wait('your first message to them has not been recorded as sent for this event');
          continue;
        }
        anchor = latestSent(mine.filter((m) => m.kind === 'invitation' || m.kind === kind));
      } else {
        anchor = latestSent(ofKind);
      }
      // Rounds of a reply chase are counted since your latest recorded first message (a re-approach
      // starts over); other kinds count every sent chase for the event.
      const lastInvitation =
        kind === 'chase_reply'
          ? latestSent(mine.filter((m) => m.kind === 'invitation'))?.sentAt
          : undefined;
      const sent = ofKind.filter(
        (m) =>
          m.status === 'sent' &&
          (lastInvitation === undefined || (m.sentAt ?? '') >= lastInvitation),
      ).length;
      const anchorDay = anchor?.sentAt ? utcDay(new Date(anchor.sentAt)) : undefined;
      const elapsed = anchorDay === undefined ? undefined : daysBetween(anchorDay, today);
      const intervalOk = elapsed === undefined || elapsed >= policy.chaseMinIntervalDays;
      const nextOn =
        anchorDay === undefined ? undefined : anchorDay + policy.chaseMinIntervalDays * DAY_MS;
      const since =
        anchor?.sentAt === undefined
          ? ''
          : `last ${anchor.kind} sent ${anchor.sentAt.slice(0, 10)} (${String(elapsed)} days ago)`;
      const block = (why: BlockedItem['why'], reason: string): void => {
        out.blocked.push({ speakerId: speaker.id, kind, roundsSent: sent, why, reason });
      };

      // Too close to the event for any further message: a human calls instead. This is what makes
      // every chase kind end in a task, whatever CHASE_MAX_ROUNDS x CHASE_MIN_INTERVAL_DAYS is.
      if (today > lastDraftDay) {
        block(
          'no_time',
          `${[since, `still ${speaker.status}`].filter(Boolean).join(', ')}: no further chase can give ${String(MIN_NOTICE_DAYS)} days' notice before ${ymd(eventDay)}`,
        );
        continue;
      }
      if (sent >= policy.chaseMaxRounds) {
        // The last chase gets its full interval to be answered before a human is asked to call
        // (or until the window closes, whichever comes first: see above).
        if (!intervalOk) {
          wait(`${since}; at the chase limit, waiting out the interval`, ymd(nextOn ?? today));
          continue;
        }
        block(
          'limit',
          `${String(sent)} ${kind} sent, ${since}, still ${speaker.status}: chase limit ${String(policy.chaseMaxRounds)} reached`,
        );
        continue;
      }
      if (!intervalOk) {
        wait(
          `${since}; next chase due after ${String(policy.chaseMinIntervalDays)} days`,
          ymd(Math.min(nextOn ?? today, lastDraftDay + DAY_MS)),
        );
        continue;
      }
      const reason = [
        `status ${speaker.status}`,
        from === null ? '' : `${rule.label} reached`,
        since,
        `chase ${String(sent + 1)} of ${String(policy.chaseMaxRounds)}`,
      ]
        .filter(Boolean)
        .join(', ');
      due.push({
        speakerId: speaker.id,
        kind,
        round: nextRound,
        reason,
        dueOn: ymd(
          Math.max(...[from, nextOn].filter((x): x is number => typeof x === 'number'), 0) || today,
        ),
      });
    }
  }

  // A re-draft request that no rule picked up is reported, never silently dropped or forced.
  for (const r of redrafts) {
    if (redraftUsed.has(r)) continue;
    const who = input.speakers.find((x) => x.id === r.speakerId);
    out.notes.push(
      who === undefined
        ? `--redraft ${r.kind}: no speaker ${r.speakerId} in this event's pipeline.`
        : `--redraft ${r.kind} for ${who.name} ignored: ${redraftWhy(who, r.kind, input)}`,
    );
  }

  out.outreach.sort(
    (a, b) => a.dueOn.localeCompare(b.dueOn) || a.speakerId.localeCompare(b.speakerId),
  );
  due.sort(
    (a, b) =>
      a.dueOn.localeCompare(b.dueOn) ||
      a.speakerId.localeCompare(b.speakerId) ||
      KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind),
  );
  out.actions = due.slice(0, policy.maxDraftsPerRun);
  out.deferred = due.slice(policy.maxDraftsPerRun);
  if (out.deferred.length > 0) {
    out.notes.push(
      `${String(due.length)} messages are due; MAX_DRAFTS_PER_RUN is ${String(policy.maxDraftsPerRun)}, so ${String(out.deferred.length)} wait for the next run.`,
    );
  }
  return out;
}
