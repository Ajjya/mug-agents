import type { EventSpeaker, Handover, Produced, ProducedOutput } from '../domain/event.schema.js';
import { deckPlan, imageChanges } from '../deck/deck-plan.js';
import { reportFacts } from './expense-form.js';
import { isUnexplained } from './expense-guards.js';
import { changedFacts, factsOf, listingFacts, postFacts } from './listing-facts.js';
import { utcToLocal } from './local-time.js';
import { isSkipped, segmentSpeakers } from './talk-order.js';
import {
  cityOf,
  activeTalks,
  deckMoved,
  isConfirmed,
  isDeclined,
  isFreeText,
  personName,
  registrationLink,
  speakerName,
  statusFor,
  type RecordContext,
} from './record-view.js';

/**
 * M5 (amended 2026-12-16): what each output of the record needs before it can be produced, and whether it has been.
 *
 * An output is produced when its PRECONDITIONS hold, never on a calendar date. A lead time is guidance: its date is
 * printed beside blocked and ready outputs alike, to DESCRIBE where things stand ("that is 29 December, 13 days away";
 * once passed, "that was 29 December; you are 6 weeks out"), never to prescribe. Nothing here says due, late or
 * overdue, and no state depends on a date except "the event has happened".
 *
 * The states of an output:
 *  - blocked: the preconditions that do not hold yet, each with whose work it is;
 *  - ready: it can be produced now, with what is still to fill in while producing it;
 *  - produced: only for what leaves the system (a post, the Luma page). Its text and any image exist and are recorded,
 *    and nothing has been published: the handover to a chat;
 *  - done: the organiser recorded it as produced (`event produced`), or a post was marked published.
 *
 * The Luma page is not a post: it is created once, then updated as facts change, so before the event it is never done.
 * Once it exists it is one of:
 *  - live: it has a URL, and shows what the record says;
 *  - outdated: it has a URL, and a fact shown on it has changed since its text was written. Computed, not stored
 *    (listing-facts.ts), so no write can forget to set it, and a fact changed back makes the page live again.
 *
 * The event's own state decides which outputs are asked about at all:
 *  - cancelled: none. Nobody produces anything for an event that is not happening, so the list is empty;
 *  - closed (`closedAt`): only what was recorded as produced. It happened, and the organiser is done with it;
 *  - over (phase `done`, or its day has passed): the thank-you post, the closing form and the expense report, which are
 *    still owed, and
 *    whatever was recorded as produced. An output made before the event can no longer matter;
 *  - otherwise: all of them.
 */

export const CONSUMERS = [
  'Activation form',
  'Listing (Luma)',
  'Announcement post',
  'Speaker posts',
  'Event deck',
  'Run of show / MC script',
  'Thank-you post',
  'Closing form',
  'Expense report',
] as const;
export type Consumer = (typeof CONSUMERS)[number];

/** What is owed after the event. Every other output is made before it. */
const AFTER_EVENT: ReadonlySet<Consumer> = new Set<Consumer>([
  'Thank-you post',
  'Closing form',
  'Expense report',
]);

/** What `event -- missing`, the page and the bot print for a cancelled event. */
export const CANCELLED_TEXT = 'This event is cancelled: nothing is owed for it.';

/** The output each consumer records as produced. Speaker posts are recorded per speaker. */
export const OUTPUT_OF: Record<Consumer, ProducedOutput> = {
  'Activation form': 'activation_form',
  'Listing (Luma)': 'listing',
  'Announcement post': 'announcement',
  'Speaker posts': 'speaker_post',
  'Event deck': 'event_deck',
  'Run of show / MC script': 'mc_script',
  'Thank-you post': 'thank_you_post',
  'Closing form': 'closing_form',
  'Expense report': 'expense_report',
};

/**
 * Whose work a missing precondition is: the organiser's, the tool's (a command that derives it from what is already
 * stored), or nobody's (the event has to have happened).
 */
export type Owner = 'you' | 'the tool' | 'the event day';

export interface Precondition {
  /** For the header line: "blocked on a venue and a confirmed speaker". */
  short: string;
  /** The same, when several speakers each lack it ("abstracts"). */
  shortPlural?: string;
  what: string;
  owner: Owner;
  /** The next step, when there is a command for it. */
  how?: string;
}

/** In `changed`: the text may be right, and its picture is of a deck that is not the one there now. */
export const DECK_MOVED = 'the deck, since the image was drawn from it';

interface Common {
  consumer: Consumer;
  label: string;
  /** Where the event and the guidance date stand, in words. Absent when the event has no date, and once done. */
  position?: string;
  /** Speaker posts: one part per speaker on the record. */
  parts?: Readiness[];
  /** A speaker post: whose. */
  speakerId?: string;
}
export type Readiness =
  | (Common & { state: 'blocked'; blockedBy: Precondition[] })
  | (Common & { state: 'ready'; toFill: string[] })
  /** `artefact` is absent only on the line that sums up the speaker posts; `changed`: facts changed since (listing). */
  | (Common & { state: 'produced'; artefact?: Handover; changed: string[] })
  | (Common & { state: 'live'; on: string; url: string })
  /** `artefact`: a newer text is already written for the update. */
  | (Common & {
      state: 'outdated';
      on: string;
      url: string;
      changed: string[];
      artefact?: Handover;
    })
  /** `changed`, the expense report only: the record's rows are no longer those of the `files` that were attached. */
  | (Common & {
      state: 'done';
      on: string;
      url?: string;
      changed?: string[];
      files?: Handover['files'];
    });

/**
 * Lead-time guidance: describes, never gates.
 *  - activation form: the organiser, 2026-12-16: the form suggests 8 weeks before the event;
 *  - speaker posts: spec §5.7, planned across the two weeks before the event.
 */
export const GUIDANCE_WEEKS: Partial<Record<Consumer, number>> = {
  'Activation form': 8,
  'Speaker posts': 2,
};

/** What the receipts folder holds, read by the CLI (the views stay pure). */
export interface ReceiptsState {
  /** A receipts draft is written and not yet accepted. */
  draftPending: boolean;
  /** How many things refuse the expense report (expense-guards.ts, or what the daily run has just been told). */
  refused?: number;
}

const lc = (s: string): string => s.toLowerCase();
const plural = (n: number, w: string): string => `${String(n)} ${w}${n === 1 ? '' : 's'}`;

/** Whole calendar days from `a` to `b`, both YYYY-MM-DD. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}
function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}
/** "29 December". */
export function dayMonth(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  });
}
/** "13 days", "6 weeks": weeks from two weeks on, whole units, never rounded up. */
export function span(days: number): string {
  const d = Math.abs(days);
  return d >= 14 ? plural(Math.floor(d / 7), 'week') : plural(d, 'day');
}

/**
 * Where things stand for one output, in words that describe a position. The guidance date is computed from the
 * event's local day; "today" is the local day of `now`.
 */
export function position(
  consumer: Consumer,
  eventDate: string | undefined,
  timeZone: string,
  now: Date,
): string | undefined {
  if (!eventDate) return undefined;
  const eventDay = utcToLocal(eventDate, timeZone).day;
  const today = utcToLocal(now.toISOString(), timeZone).day;
  const toEvent = daysBetween(today, eventDay);
  const eventNow =
    toEvent > 0
      ? `you are ${span(toEvent)} out`
      : toEvent === 0
        ? 'the event is today'
        : `the event was ${span(toEvent)} ago`;

  if (AFTER_EVENT.has(consumer))
    return toEvent > 0
      ? `After the event, on ${dayMonth(eventDay)}, ${span(toEvent)} away.`
      : toEvent === 0
        ? 'The event is today.'
        : `The event was ${span(toEvent)} ago, on ${dayMonth(eventDay)}.`;

  const weeks = GUIDANCE_WEEKS[consumer];
  if (weeks === undefined)
    return toEvent > 0
      ? `The event is ${span(toEvent)} away, on ${dayMonth(eventDay)}.`
      : toEvent === 0
        ? 'The event is today.'
        : `The event was ${span(toEvent)} ago, on ${dayMonth(eventDay)}.`;

  const g = addDays(eventDay, -7 * weeks);
  const toGuide = daysBetween(today, g);
  if (consumer === 'Activation form') {
    const lead = `The form suggests ${String(weeks)} weeks before the event — `;
    if (toGuide > 0) return `${lead}that is ${dayMonth(g)}, ${span(toGuide)} away.`;
    if (toGuide === 0) return `${lead}that is today, ${dayMonth(g)}.`;
    return `${lead}that was ${dayMonth(g)}; ${eventNow}.`;
  }
  const lead = `Planned from ${toGuide === 0 ? 'today, ' : ''}${dayMonth(g)}, ${String(weeks)} weeks before`;
  return toGuide >= 0 ? `${lead}.` : `${lead}; ${eventNow}.`;
}

const isFor =
  (output: ProducedOutput, speakerId?: string) =>
  (p: { output: ProducedOutput; speakerId?: string | undefined }): boolean =>
    p.output === output &&
    (speakerId === undefined || (p.speakerId !== undefined && lc(p.speakerId) === lc(speakerId)));

function producedEntry(
  ctx: RecordContext,
  output: ProducedOutput,
  speakerId?: string,
): Produced | undefined {
  return (ctx.event.produced ?? []).find(isFor(output, speakerId));
}

/** "4 November 2026". */
export const longDay = (day: string): string => `${dayMonth(day)} ${day.slice(0, 4)}`;

/** The day the organiser closed it, in words; undefined while it is open. */
export function closedOn(ctx: Pick<RecordContext, 'event' | 'timeZone'>): string | undefined {
  const at = ctx.event.closedAt;
  return at === undefined ? undefined : longDay(utcToLocal(at, ctx.timeZone).day);
}

/** What `event -- missing` and the page say of a closed event, before what was recorded as done. */
export function closedText(ctx: Pick<RecordContext, 'event' | 'timeZone'>): string | undefined {
  const on = closedOn(ctx);
  return on && `This event is closed, since ${on}: it happened, and nothing more is owed for it.`;
}

/** Marked done, closed, or its local day has passed. On the day itself the event is not over. */
export function isOver(ctx: Pick<RecordContext, 'event' | 'timeZone'>, now: Date): boolean {
  const e = ctx.event;
  return (
    e.phase === 'done' ||
    e.closedAt !== undefined ||
    (e.date !== undefined &&
      utcToLocal(e.date, ctx.timeZone).day < utcToLocal(now.toISOString(), ctx.timeZone).day)
  );
}

/** It has begun, or it is over. */
export const hasHappened = (ctx: RecordContext, now: Date): boolean =>
  isOver(ctx, now) || (ctx.event.date !== undefined && Date.parse(ctx.event.date) <= now.getTime());

/** Once the event is over, an output made before it is kept only where it was recorded as produced. */
function keptWhenOver(r: Readiness): Readiness[] {
  if (AFTER_EVENT.has(r.consumer) || r.state === 'done') return [r];
  // Nobody updates the page of an event that has happened.
  if (r.state === 'live' || r.state === 'outdated')
    return [{ state: 'done', consumer: r.consumer, label: r.label, on: r.on, url: r.url }];
  const parts = (r.parts ?? []).filter((p) => p.state === 'done');
  const last = parts
    .map((p) => p.on)
    .sort()
    .at(-1);
  return last === undefined
    ? []
    : [{ state: 'done', consumer: r.consumer, label: r.label, on: last, parts }];
}

/** Empty for a cancelled event, and for a closed one with nothing recorded as done. */
export function readiness(
  ctx: RecordContext,
  now: Date,
  receipts: ReceiptsState = { draftPending: false },
): Readiness[] {
  const e = ctx.event;
  if (e.phase === 'cancelled') return [];
  const l = e.listing ?? {};
  // M8: a declined speaker is skipped: no post, abstract or photo is asked for them, and they are not "on the record
  // but not confirmed". Their talk stays in the record.
  const talks = activeTalks(ctx);
  const confirmed = talks.filter((t) => isConfirmed(ctx, t));
  const unconfirmed = talks.filter((t) => !isConfirmed(ctx, t));
  const happened = hasHappened(ctx, now);

  // ---- the preconditions, each with whose work it is ----
  const date: Precondition | null = e.date
    ? null
    : { short: 'an event date', what: 'an event date', owner: 'you', how: 'set it on the record' };

  const venueOk =
    e.venue?.mode === 'virtual' ||
    ((e.venue?.mode === 'physical' || e.venue === undefined) && ctx.venue !== null);
  const venue: Precondition | null = venueOk
    ? null
    : {
        short: 'a venue',
        what:
          e.venue?.mode === 'tbc'
            ? 'a venue (the record says TBC)'
            : `a venue: no venue organisation is linked${e.notes ? ' (the notes are free text and are never read as a venue)' : ''}`,
        owner: 'you',
        how: 'npm run event -- venue <id> --organisation <orgId> (or --name "..." to create one) [--mode virtual]',
      };

  const notConfirmedNames = unconfirmed.map(
    (t) =>
      `${speakerName(ctx, t.speakerId)} (${statusFor(ctx.speakers.get(lc(t.speakerId)), e._id) ?? 'no status'})`,
  );
  const aConfirmedSpeaker: Precondition | null =
    confirmed.length > 0
      ? null
      : {
          short: 'a confirmed speaker',
          what: `at least one confirmed speaker${
            talks.length === 0
              ? ': no speaker is on the record'
              : `: on the record but not confirmed: ${notConfirmedNames.join(', ')}`
          }`,
          owner: 'you',
        };

  const eventDay: Precondition | null = happened
    ? null
    : {
        short: 'the event day',
        what: e.date ? 'the event has happened' : 'the event has happened (it has no date yet)',
        owner: 'the event day',
      };

  const out: Readiness[] = [];
  const state = (
    consumer: Consumer,
    pre: (Precondition | null)[],
    toFill: string[],
    label: string = consumer,
    speakerId?: string,
  ): Readiness => {
    const output = OUTPUT_OF[consumer];
    const entry = producedEntry(ctx, output, speakerId);
    const artefact = (e.handovers ?? []).find(isFor(output, speakerId));
    const who = speakerId === undefined ? {} : { speakerId };
    // A newer report made by hand after one was recorded as done waits like any other.
    if (entry?.output === 'expense_report' && !artefact) {
      const { on, shown, files } = entry;
      const changed = shown ? changedFacts(shown, reportFacts(e.expenses ?? [])) : [];
      return {
        state: 'done',
        consumer,
        label,
        on,
        ...(changed.length > 0 ? { changed } : {}),
        ...(files ? { files } : {}),
      };
    }
    if (entry && entry.output !== 'expense_report') {
      const { on, url, shown } = entry;
      if (!shown || !url)
        return { state: 'done', consumer, label, on, ...(url ? { url } : {}), ...who };
      const changed = changedFacts(shown, listingFacts(ctx));
      return changed.length === 0
        ? { state: 'live', consumer, label, on, url }
        : {
            state: 'outdated',
            consumer,
            label,
            on,
            url,
            changed,
            ...(artefact ? { artefact } : {}),
          };
    }
    const pos = position(consumer, e.date, ctx.timeZone, now);
    const at = { ...(pos === undefined ? {} : { position: pos }), ...who };
    const blockedBy = [
      ...pre.filter((p): p is Precondition => p !== null),
      // What was already made does not need them again.
      ...(artefact
        ? []
        : (ctx.missingFiles ?? []).filter((f) => f.output === consumer).map((f) => f.need)),
    ];
    if (blockedBy.length > 0) return { state: 'blocked', consumer, label, blockedBy, ...at };
    // After the preconditions: a text written for a speaker who is no longer confirmed must not go out.
    if (artefact) {
      const now =
        artefact.output === 'expense_report'
          ? reportFacts(e.expenses ?? [])
          : factsOf({ output: artefact.output, speakerId }, postFacts(ctx));
      const changed = [
        ...(artefact.shown ? changedFacts(artefact.shown, now) : []),
        ...imageChanges(ctx, artefact.imageShows),
        ...(artefact.imageFrom && deckMoved(ctx, artefact.imageFrom) ? [DECK_MOVED] : []),
      ];
      return { state: 'produced', consumer, label, artefact, changed, ...at };
    }
    return { state: 'ready', consumer, label, toFill, ...at };
  };
  const decide = (consumer: Consumer, pre: (Precondition | null)[], toFill: string[]): void => {
    out.push(state(consumer, pre, toFill));
  };

  // ---- Activation form: a date, a venue, at least one confirmed speaker ----
  const activationFill: string[] = [];
  if (!ctx.organiser.name) activationFill.push('organiser full name (config ORGANISER_NAME)');
  if (!ctx.organiser.email) activationFill.push('organiser email (config ORGANISER_EMAIL)');
  if (!cityOf(ctx))
    activationFill.push('city (on the event, or config EVENT_CITY for every event)');
  if (e.capacity === undefined) activationFill.push('expected size (capacity)');
  else if (e.capacity.source === undefined)
    activationFill.push(
      `a source for the expected size (${String(e.capacity.value)} is recorded with no source)`,
    );
  if (ctx.venue && !ctx.venue.address)
    activationFill.push(`venue address (on the organisation ${ctx.venue.name})`);
  decide('Activation form', [date, venue, aConfirmedSpeaker], activationFill);

  // ---- Listing: the same three; the rest is filled in while writing it ----
  const listingFill: string[] = [];
  if (!e.startTime) listingFill.push('start time');
  if (!e.endTime) listingFill.push('end time');
  if (ctx.venue && !ctx.venue.address)
    listingFill.push(`venue address (on the organisation ${ctx.venue.name})`);
  if (!l.description) listingFill.push('listing description');
  if (!l.registrationUrl) listingFill.push('registration link');
  if (l.foodProvided === undefined) listingFill.push('whether food and drinks are provided');
  if (l.registrationRestricted === undefined)
    listingFill.push('whether entry is restricted to registered people');
  for (const t of confirmed) {
    const who = speakerName(ctx, t.speakerId);
    if (!t.title) listingFill.push(`${who}: title`);
    if (!t.abstract) listingFill.push(`${who}: abstract`);
    if (!t.aboutTheAuthor) listingFill.push(`${who}: about the author`);
    if (!t.language) listingFill.push(`${who}: language`);
    if (t.durationMinutes === undefined) listingFill.push(`${who}: duration`);
    if (!ctx.speakers.get(lc(t.speakerId))?.handles.linkedin)
      listingFill.push(`${who}: LinkedIn (on the speaker)`);
    if (!t.photo) listingFill.push(`${who}: photo`);
  }
  decide('Listing (Luma)', [date, venue, aConfirmedSpeaker], listingFill);

  // ---- Announcement post: the event itself, so what the listing needs ----
  const announcementFill: string[] = [];
  if (!e.startTime) announcementFill.push('start time');
  if (!registrationLink(e)) announcementFill.push('registration link');
  decide('Announcement post', [date, venue, aConfirmedSpeaker], announcementFill);

  // ---- Speaker posts: one per speaker on the record, each needing confirmation, an abstract and a photo ----
  if (talks.length === 0) decide('Speaker posts', [aConfirmedSpeaker], []);
  else {
    const parts = talks.map((t) => {
      const who = speakerName(ctx, t.speakerId);
      const status = statusFor(ctx.speakers.get(lc(t.speakerId)), e._id);
      const pre: (Precondition | null)[] = [
        isConfirmed(ctx, t)
          ? null
          : {
              short: 'confirmation',
              shortPlural: 'confirmations',
              what: `${who} confirmed for this event (status: ${status ?? 'none'})`,
              owner: 'you',
            },
        t.abstract
          ? null
          : {
              short: 'an abstract',
              shortPlural: 'abstracts',
              what: `${who}: abstract`,
              owner: 'you',
              how: 'npm run event -- set <id> --field speakers.<speakerId>.abstract, or intake from their mail',
            },
        t.photo
          ? null
          : {
              short: 'a photo',
              shortPlural: 'photos',
              what: `${who}: photo`,
              owner: 'you',
              how: 'npm run event -- photo --event <id> --speaker <id> --file <path> --source "..."',
            },
      ];
      const { position: _p, ...part } = state(
        'Speaker posts',
        pre,
        postFill(t, who),
        who,
        t.speakerId,
      );
      return part;
    });
    const pos = position('Speaker posts', e.date, ctx.timeZone, now);
    const at = pos === undefined ? {} : { position: pos };
    const consumer = 'Speaker posts' as const;
    const label = consumer;
    const doneOn = parts.flatMap((p) => (p.state === 'done' ? [p.on] : [])).sort();
    if (doneOn.length === parts.length) {
      const last = doneOn.at(-1) ?? '';
      out.push({ state: 'done', consumer, label, on: last, parts });
    } else if (parts.some((p) => p.state === 'ready'))
      out.push({ state: 'ready', consumer, label, toFill: [], parts, ...at });
    else if (parts.some((p) => p.state === 'produced'))
      out.push({ state: 'produced', consumer, label, changed: [], parts, ...at });
    else
      out.push({
        state: 'blocked',
        consumer,
        label,
        blockedBy: parts.flatMap((p) => (p.state === 'blocked' ? p.blockedBy : [])),
        parts,
        ...at,
      });
  }

  // ---- Event deck: one part per slide (M12). A slide is blocked while anything on it is missing, also when it can be
  // made with the kit's own text in the place: such a slide is not one to publish. ----
  const deckOn = producedEntry(ctx, OUTPUT_OF['Event deck'])?.on;
  if (deckOn) out.push({ state: 'done', consumer: 'Event deck', label: 'Event deck', on: deckOn });
  else {
    const parts = deckPlan(ctx).slides.map((s): Readiness => {
      const { position: _p, ...part } = state(
        'Event deck',
        [...s.needs, ...s.standIns],
        [],
        s.label,
      );
      return part;
    });
    const pos = position('Event deck', e.date, ctx.timeZone, now);
    const common = {
      consumer: 'Event deck' as const,
      label: 'Event deck',
      parts,
      ...(pos === undefined ? {} : { position: pos }),
    };
    if (parts.some((p) => p.state === 'ready')) out.push({ state: 'ready', toFill: [], ...common });
    else
      out.push({
        state: 'blocked',
        // What several slides wait on is one thing to do (the times).
        blockedBy: [
          ...new Map(
            parts
              .flatMap((p) => (p.state === 'blocked' ? p.blockedBy : []))
              .map((p) => [p.what, p] as const),
          ).values(),
        ],
        ...common,
      });
  }

  // ---- Run of show / MC script: a run of show to read from (a declined speaker's segment is skipped) ----
  const ros = (e.runOfShow ?? []).filter((r) => !isSkipped(r, (id) => isDeclined(ctx, id)));
  const rosFill: string[] = [];
  if (!e.startTime) rosFill.push('start time');
  // Its minutes are worked out between the two.
  if (!e.endTime) rosFill.push('end time');
  for (const t of confirmed) {
    // They are introduced from their own words, and from nothing else.
    if (!t.aboutTheAuthor) rosFill.push(`${speakerName(ctx, t.speakerId)}: about the author`);
    if (!ros.some((r) => segmentSpeakers(r).some((id) => lc(id) === lc(t.speakerId))))
      rosFill.push(`${speakerName(ctx, t.speakerId)}: no segment in the run of show`);
    if (!t.title) rosFill.push(`${speakerName(ctx, t.speakerId)}: title`);
    if (t.durationMinutes === undefined) rosFill.push(`${speakerName(ctx, t.speakerId)}: duration`);
  }
  (e.runOfShow ?? []).forEach((r, i) => {
    if (!ros.includes(r)) return;
    if (isFreeText(r.runBy))
      rosFill.push(
        `segment ${String(i + 1)}: "${personName(ctx, r.runBy)}" is not a contact (add them, then reference them)`,
      );
    if (!r.runBy) rosFill.push(`segment ${String(i + 1)}: who introduces it`);
    if (r.kind === 'speaker' && segmentSpeakers(r).length === 0)
      rosFill.push(`segment ${String(i + 1)}: a speaker`);
    if (r.kind === 'host_talk' && !r.presenter)
      rosFill.push(`segment ${String(i + 1)}: host talk presenter`);
  });
  decide(
    'Run of show / MC script',
    [
      ros.length > 0
        ? null
        : {
            short: 'a run of show',
            what: 'a run of show',
            owner: 'you',
            how: 'npm run event -- run-of-show <id> add ...',
          },
    ],
    rosFill,
  );

  // ---- Thank-you post: the event has happened, and there is a speaker to thank ----
  decide(
    'Thank-you post',
    [eventDay, aConfirmedSpeaker],
    e.outcome ? [] : ['how many people came (the outcome)'],
  );

  // ---- Closing form: the event has happened, and its outcome ----
  decide(
    'Closing form',
    [
      eventDay,
      e.outcome
        ? null
        : {
            short: 'the outcome',
            what: 'the outcome: attendance, what went well, what went badly',
            owner: 'you',
            how: 'npm run event -- outcome <id> --attendance <n> --went-well "..." --went-badly "..."',
          },
    ],
    [],
  );

  // ---- Expense report: the event has happened, and its receipts are on the record ----
  const lines = e.expenses ?? [];
  const unexplained = lines.filter(isUnexplained).length;
  const receiptsPre: Precondition | null =
    lines.length > 0
      ? unexplained === 0
        ? null
        : {
            short: 'missing receipts',
            what: `receipts: ${String(unexplained)} expense line(s) have no receipt, and no reason recorded`,
            owner: 'you',
            how: 'npm run event -- expense <id> set --at <n> --field no-receipt-reason --value "..."',
          }
      : receipts.draftPending
        ? {
            short: 'accepting the receipts',
            what: 'receipts: a draft is written and waits for you to accept it',
            owner: 'you',
            how: 'npm run event -- expense <id> accept',
          }
        : {
            short: 'receipts',
            what: 'receipts: none on the record',
            owner: 'you',
            how: 'npm run event -- receipts <id> --dir <folder> (the tool reads them), then expense <id> accept',
          };
  decide('Expense report', [eventDay, receiptsPre], []);

  if (!isOver(ctx, now)) return out;
  const kept = out.flatMap(keptWhenOver);
  return e.closedAt === undefined ? kept : kept.filter((r) => r.state === 'done');
}

function postFill(t: EventSpeaker, who: string): string[] {
  const fill: string[] = [];
  if (!t.title) fill.push(`${who}: title`);
  if (!t.deck) fill.push(`${who}: deck (a slide screenshot; the post can go out without it)`);
  return fill;
}

const OWNER_WORDS: Record<Owner, string> = {
  you: 'yours',
  'the tool': "the tool's",
  'the event day': 'waits for the event day',
};

/** "a venue and a confirmed speaker"; a precondition several speakers lack is named once, in the plural. */
export function blockedOn(blockedBy: Precondition[]): string {
  const counts = new Map<string, { p: Precondition; n: number }>();
  for (const p of blockedBy) {
    const c = counts.get(p.short);
    if (c) c.n++;
    else counts.set(p.short, { p, n: 1 });
  }
  const names = [...counts.values()].map(({ p, n }) =>
    n > 1 && p.shortPlural ? p.shortPlural : p.short,
  );
  return names.length <= 1
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;
}

/** "ready", or "ready for 1 of 3" when the parts differ. */
function partly(r: Readiness, state: Readiness['state']): string {
  const n = r.parts?.filter((p) => p.state === state).length ?? 0;
  return r.parts && n < r.parts.length
    ? `${state} for ${String(n)} of ${String(r.parts.length)}`
    : state;
}

function headOf(r: Readiness): string {
  switch (r.state) {
    case 'done':
      return `done (${r.on.slice(0, 10)})${r.url ? ` ${r.url}` : ''}${r.changed ? ', and the record has changed since' : ''}`;
    case 'live':
      return `live, up to date (${r.on.slice(0, 10)}) ${r.url}`;
    case 'outdated':
      return `OUT OF DATE since it was last updated (${r.on.slice(0, 10)}) ${r.url}`;
    case 'produced':
      return r.consumer === 'Expense report'
        ? 'produced, to attach to the closing form'
        : r.consumer === 'Run of show / MC script'
          ? 'written, to read from on the evening'
          : `${partly(r, 'produced')}, not published yet`;
    case 'ready':
      return partly(r, 'ready');
    case 'blocked':
      return `blocked on ${blockedOn(r.blockedBy)}`;
  }
}

/** The files of what waits, by what each is, in the order they are shown. */
export function artefactFiles(a: Handover): Record<string, string> {
  return {
    ...(a.text ? { text: a.text } : {}),
    ...(a.image ? { image: a.image } : {}),
    ...(a.files ? { form: a.files.form } : {}),
    ...(a.files?.receipts ? { receipts: a.files.receipts } : {}),
  };
}

function renderOne(r: Readiness, indent: string, out: string[]): void {
  const head = headOf(r);
  out.push(`${indent}${r.label}: ${head}`);
  const inner = `${indent}  `;
  if (r.position) out.push(`${inner}${r.position}`);
  if (r.parts) {
    for (const p of r.parts) renderOne(p, inner, out);
    return;
  }
  if (r.state === 'produced' || r.state === 'outdated') {
    for (const c of r.changed)
      out.push(
        `${inner}- ${r.state === 'outdated' ? 'changed' : 'changed since it was written'}: ${c}`,
      );
    if (r.artefact)
      out.push(
        ...Object.entries(artefactFiles(r.artefact)).map(([k, path]) => `${inner}${k}: ${path}`),
      );
  }
  if (r.state === 'done' && r.changed) {
    for (const c of r.changed) out.push(`${inner}- changed since it was attached: ${c}`);
    for (const [k, path] of Object.entries(r.files ?? {}))
      if (path) out.push(`${inner}attached, ${k}: ${path}`);
  }
  if (r.state === 'ready')
    for (const f of r.toFill) out.push(`${inner}to fill in while producing it: ${f}`);
  if (r.state === 'blocked')
    for (const p of r.blockedBy)
      out.push(
        `${inner}- ${p.what} [${OWNER_WORDS[p.owner]}]${p.how ? `\n${inner}    ${p.how}` : ''}`,
      );
}

export function renderReadiness(
  list: Readiness[],
  ctx: Pick<RecordContext, 'event' | 'timeZone'>,
): string {
  const closed = closedText(ctx);
  if (list.length === 0) return closed ?? CANCELLED_TEXT;
  const out: string[] = closed ? [closed, ''] : [];
  for (const r of list) renderOne(r, '', out);
  return out.join('\n');
}

// ---- M9: which consumer waits on which field ------------------------------------------------------------------

/**
 * A field a producer could fill, and the consumers that read it and are still waiting. "Waiting" is the same notion
 * the outputs above use: not recorded as produced, whether blocked, ready or produced (the Luma page goes on reading its
 * facts while it is up, so it always waits), and (for an output made before the event)
 * the event day not yet over. An event that has happened, is cancelled or is done waits on nothing a fact could give.
 */
export interface Want {
  key:
    | 'startTime'
    | 'endTime'
    | 'capacity'
    | 'city'
    | 'venue'
    | 'venueAddress'
    | 'foodProvided'
    | 'talkDuration'
    | 'talkLanguage'
    | 'speakerConfirmed';
  /** The speaker, for a talk field or a confirmation. */
  subjectId?: string;
  consumers: Consumer[];
  /** What the record holds now, as text; absent when the field is empty. */
  current?: string;
  /**
   * The record path of the value (for its source in the ledger), and the entity it lives on. A venue address is on
   * the venue organisation; a confirmation on the speaker (no ledger yet), so it has none.
   */
  path?: string;
  on?: 'event' | 'organisation';
  /** A confirmation: the speaker's status for this event now (never a value a fact contradicts). */
  status?: string;
}

/** The pre-event outputs that read each field: the same reads as `readiness` above (activationFill, listingFill, ...). */
const READS: Record<Exclude<Want['key'], 'speakerConfirmed'>, Consumer[]> = {
  startTime: ['Listing (Luma)', 'Announcement post', 'Event deck', 'Run of show / MC script'],
  endTime: ['Listing (Luma)', 'Event deck', 'Run of show / MC script'],
  capacity: ['Activation form'],
  city: ['Activation form'],
  venue: ['Activation form', 'Listing (Luma)', 'Announcement post', 'Event deck'],
  venueAddress: ['Activation form', 'Listing (Luma)', 'Event deck'],
  foodProvided: ['Listing (Luma)'],
  talkDuration: ['Listing (Luma)', 'Run of show / MC script'],
  talkLanguage: ['Listing (Luma)'],
};
const NEEDS_A_CONFIRMED_SPEAKER: Consumer[] = [
  'Activation form',
  'Listing (Luma)',
  'Announcement post',
  'Speaker posts',
  'Event deck',
];

/**
 * Every field a producer may fill on this event, with who waits on it. A field with no waiting consumer is listed
 * with `consumers: []`: a fact for it is kept, and offered only once something waits.
 */
export function wants(ctx: RecordContext, now: Date): Want[] {
  const e = ctx.event;
  const over = e.phase === 'cancelled' || isOver(ctx, now);
  const waiting = (cs: Consumer[], speakerId?: string): Consumer[] =>
    over
      ? []
      : cs.filter((c) => {
          const p = producedEntry(ctx, OUTPUT_OF[c], c === 'Speaker posts' ? speakerId : undefined);
          return p === undefined || p.shown !== undefined;
        });
  const out: Want[] = [];
  const add = (w: Want): void => {
    out.push(w);
  };
  add({
    key: 'startTime',
    consumers: waiting(READS.startTime),
    ...(e.startTime ? { current: e.startTime } : {}),
    path: 'startTime',
    on: 'event',
  });
  add({
    key: 'endTime',
    consumers: waiting(READS.endTime),
    ...(e.endTime ? { current: e.endTime } : {}),
    path: 'endTime',
    on: 'event',
  });
  add({
    key: 'capacity',
    consumers: waiting(READS.capacity),
    ...(e.capacity ? { current: String(e.capacity.value) } : {}),
    path: 'capacity',
    on: 'event',
  });
  add({
    key: 'city',
    // The configured city answers for an event that names none: nothing waits for a fact.
    consumers: !e.city && ctx.defaultCity ? [] : waiting(READS.city),
    ...(e.city ? { current: e.city } : {}),
    path: 'city',
    on: 'event',
  });
  // A venue is wanted only while none is linked and the event is not online; a linked venue is never contradicted
  // from mail (a change of venue is a retraction, M8's).
  if (e.venue?.mode !== 'virtual')
    add({
      key: 'venue',
      consumers: ctx.venue ? [] : waiting(READS.venue),
      ...(ctx.venue ? { current: ctx.venue.name } : {}),
    });
  if (ctx.venue)
    add({
      key: 'venueAddress',
      consumers: waiting(READS.venueAddress),
      ...(ctx.venue.address ? { current: ctx.venue.address } : {}),
      path: 'address',
      on: 'organisation',
    });
  add({
    key: 'foodProvided',
    consumers: waiting(READS.foodProvided),
    ...(e.listing?.foodProvided !== undefined ? { current: String(e.listing.foodProvided) } : {}),
    path: 'listing.foodProvided',
    on: 'event',
  });
  for (const t of activeTalks(ctx)) {
    const id = lc(t.speakerId);
    if (isConfirmed(ctx, t)) {
      add({
        key: 'talkDuration',
        subjectId: id,
        consumers: waiting(READS.talkDuration),
        ...(t.durationMinutes !== undefined ? { current: String(t.durationMinutes) } : {}),
        path: `speakers.${id}.durationMinutes`,
        on: 'event',
      });
      add({
        key: 'talkLanguage',
        subjectId: id,
        consumers: waiting(READS.talkLanguage),
        ...(t.language ? { current: t.language } : {}),
        path: `speakers.${id}.language`,
        on: 'event',
      });
    } else {
      // Not confirmed yet: every output that needs a confirmed speaker waits on it, if the table allows the step.
      const status = statusFor(ctx.speakers.get(id), e._id);
      add({
        key: 'speakerConfirmed',
        subjectId: id,
        consumers: waiting(NEEDS_A_CONFIRMED_SPEAKER, id),
        ...(status ? { status } : {}),
      });
    }
  }
  return out;
}
