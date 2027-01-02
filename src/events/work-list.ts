import type { Event, ProducedOutput } from '../domain/event.schema.js';
import { utcToLocal } from './local-time.js';
import {
  dayMonth,
  daysBetween,
  DECK_MOVED,
  GUIDANCE_WEEKS,
  isOver,
  OUTPUT_OF,
  readiness,
  span,
  type Consumer,
  type Precondition,
  type Readiness,
  type ReceiptsState,
} from './readiness.js';
import { registrationLink, type RecordContext } from './record-view.js';

/**
 * The organiser's list, across events: what can be done now, what waits on them, what waits on the event, and what nothing makes yet. The morning
 * report prints it, and sends it with the digest. It is an inventory and it never judges:
 *  - it is complete, and a line that was not on it on the last earlier day is marked "new". Nothing else sets one line
 *    apart from another: not how long it has been there, and not that the event has passed;
 *  - it says no date but the event's own, and one lead time that is MongoDB's rule, as a fact;
 *  - it carries nothing from the record: no title, name, address or link. An event is its date. That is why only the
 *    `short` wording of a precondition is used: `what` names speakers.
 */

type Section = 'now' | 'you' | 'event' | 'unmade';

/** Who or what makes an output once it is ready. */
export type Way = 'chat' | 'hand' | 'daily run' | 'nothing yet';

/**
 * The path of each output from ready to made. An output with none is never offered as something to do, and nothing is
 * asked of the organiser for its sake: the list must not send them to look for what does not exist. A new output has
 * to say its path here before it compiles; when a generator is written, this is the line that changes.
 */
export const MADE: Record<Consumer, { way: Way; how: string }> = {
  'Activation form': { way: 'hand', how: 'by hand, from npm run event -- show' },
  'Listing (Luma)': { way: 'chat', how: 'in a chat' },
  'Announcement post': { way: 'chat', how: 'in a chat' },
  'Speaker posts': { way: 'chat', how: 'in a chat' },
  'Event deck': { way: 'daily run', how: 'the daily run builds it' },
  'Run of show / MC script': { way: 'chat', how: 'in a chat' },
  'Thank-you post': { way: 'chat', how: 'in a chat' },
  'Closing form': { way: 'hand', how: 'by hand, from npm run event -- show' },
  'Expense report': { way: 'daily run', how: 'the daily run makes it' },
};

export interface WorkLine {
  text: string;
  /** What the line stands for, one key each, to tell a new line from one that was there. Ids, never names. */
  keys: string[];
  /** Can be done now: which output, as the published route names it, for which speakers, and how it is made. */
  output?: ProducedOutput;
  speakerIds?: string[];
  way?: Way;
}

export interface EventWork {
  eventId: string;
  /** The event's local day; null when it has none. */
  day: string | null;
  over: boolean;
  heading: string;
  /** Can be done now. */
  now: WorkLine[];
  /** Waiting on the organiser: one line per missing thing. */
  you: WorkLine[];
  /** Waiting on the event. */
  event: WorkLine[];
  /** Its facts are all there, and nothing makes it yet: not something to do. */
  unmade: WorkLine[];
}

const NAME: Record<Consumer, string> = {
  'Activation form': 'activation form',
  'Listing (Luma)': 'Luma page',
  'Announcement post': 'announcement',
  'Speaker posts': 'speaker post',
  'Event deck': 'event deck',
  'Run of show / MC script': 'MC script',
  'Thank-you post': 'thank-you post',
  'Closing form': 'closing form',
  'Expense report': 'expense report',
};

const plural = (n: number, w: string): string => `${String(n)} ${w}${n === 1 ? '' : 's'}`;

/** Every output on its own: each speaker's post, each slide. */
const each = (list: Readiness[]): Readiness[] => list.flatMap((r) => r.parts ?? [r]);

/** What one output, with its text or files if it has them, asks for now. Undefined: nothing. */
function doable(r: Readiness): { state: string; note?: string } | undefined {
  switch (r.state) {
    case 'ready':
      return { state: 'ready', note: MADE[r.consumer].how };
    case 'produced': {
      const stale = [
        ...(r.changed.some((c) => c !== DECK_MOVED) ? ['; the record has changed since'] : []),
        ...(r.changed.includes(DECK_MOVED)
          ? ['; the deck has changed since its image was made']
          : []),
      ].join('');
      return {
        state: 'produced',
        note:
          r.consumer === 'Expense report'
            ? `produced, ${plural(Object.keys(r.artefact?.files ?? {}).length, 'file')} waiting to attach${stale}`
            : r.consumer === 'Run of show / MC script'
              ? `written, to read from on the evening${stale}`
              : `written, to publish${stale}`,
      };
    }
    case 'outdated':
      return { state: 'outdated', note: 'to update; the record has changed since' };
    case 'done':
      return r.changed
        ? {
            state: 'changed',
            note: 'attached, and the record has changed since; a new one is made with npm run event -- expense',
          }
        : undefined;
    default:
      return undefined;
  }
}

/** Undefined when nothing is left to do for the event, or it is cancelled or closed. */
export function eventWork(
  ctx: RecordContext,
  now: Date,
  receipts?: ReceiptsState,
): EventWork | undefined {
  const e = ctx.event;
  // Also when what was attached no longer matches the record: a receipt that came late is kept, and asks nothing.
  if (e.closedAt !== undefined) return undefined;
  const list = each(readiness(ctx, now, receipts));
  const today = utcToLocal(now.toISOString(), ctx.timeZone).day;
  const day = e.date ? utcToLocal(e.date, ctx.timeZone).day : null;
  const over = isOver(ctx, now);
  const away = day === null ? undefined : daysBetween(today, day);
  const when = away === undefined ? undefined : away > 0 ? `in ${span(away)}` : 'today';
  const key = (section: Section, ...rest: string[]): string => [e._id, section, ...rest].join('|');

  // ---- can be done now: one line per output, the speaker posts in the same state together ----
  const makes = (r: Readiness, way: Way): boolean => MADE[r.consumer].way === way;
  const can = new Map<
    string,
    { consumer: Consumer; note: string; keys: string[]; speakerIds: string[] }
  >();
  for (const r of list) {
    const d = doable(r);
    // The daily run builds the deck and the expense report: there is nothing to do for them.
    if (!d || (r.state === 'ready' && (makes(r, 'daily run') || makes(r, 'nothing yet')))) continue;
    const notes = [
      ...(d.note ? [d.note] : []),
      ...(r.consumer === 'Activation form' && when !== undefined
        ? [
            `submitted ${String(GUIDANCE_WEEKS['Activation form'])} weeks ahead; the event is ${when}`,
          ]
        : []),
      ...(r.consumer === 'Announcement post' && d.state === 'ready' && !registrationLink(e)
        ? ['its registration link comes from the Luma page']
        : []),
    ].join('; ');
    const id = `${r.consumer}|${notes}`;
    const line = can.get(id) ?? { consumer: r.consumer, note: notes, keys: [], speakerIds: [] };
    if (r.speakerId) line.speakerIds.push(r.speakerId);
    // A report made again is new: the one from yesterday may be attached by now.
    const version = r.consumer === 'Expense report' && r.state === 'produced' && r.artefact?.at;
    line.keys.push(
      key(
        'now',
        r.consumer,
        r.speakerId?.toLowerCase() ?? '',
        d.state,
        ...(version ? [version] : []),
      ),
    );
    can.set(id, line);
  }

  // ---- what is missing ----
  const files = new Set((ctx.missingFiles ?? []).map((f) => f.need));
  const waits: WorkLine[] = [];
  const missing = new Map<string, { needs: Map<string, Precondition>; behind: Set<string> }>();
  for (const r of list) {
    if (r.state !== 'blocked' || makes(r, 'nothing yet')) continue;
    const untilEvent = r.blockedBy.some((p) => p.owner === 'the event day');
    if (untilEvent) waits.push({ text: NAME[r.consumer], keys: [key('event', r.consumer)] });
    for (const p of r.blockedBy) {
      // Before the event there is no outcome and no receipt to give; a file for this machine can be put there today.
      if (p.owner === 'the event day' || (untilEvent && !files.has(p))) continue;
      const m = missing.get(p.short) ?? { needs: new Map(), behind: new Set() };
      m.needs.set(p.what, p);
      m.behind.add(`${r.consumer}|${r.speakerId ?? ''}`);
      missing.set(p.short, m);
    }
  }
  const you = [...missing].map(([short, { needs, behind }]): WorkLine => {
    const many = needs.size > 1 ? [...needs.values()][0]?.shortPlural : undefined;
    return {
      text: `${many ?? short}: ${plural(behind.size, 'output')} behind this`,
      // Per speaker, so that one more speaker without an abstract is new.
      keys: [...new Set([...behind].map((b) => key('you', short, b.split('|')[1] ?? '')))],
    };
  });

  // Its rows are there, and a check refuses it: which row is in the day's report, never here.
  const refused = receipts?.refused ?? 0;
  if (
    over &&
    refused > 0 &&
    list.some((r) => r.consumer === 'Expense report' && r.state === 'ready')
  )
    you.push({
      text: `expense report: not produced, ${plural(refused, 'thing')} to put right`,
      keys: [key('you', 'Expense report', 'refused')],
    });

  const work: EventWork = {
    eventId: e._id,
    day,
    over,
    heading: day === null ? 'An event with no date' : heading(day, today, over ? undefined : when),
    now: [...can.values()].map(({ consumer, note, keys, speakerIds }) => ({
      text: `${keys.length > 1 ? plural(keys.length, NAME[consumer]) : NAME[consumer]}: ${note}`,
      keys,
      output: OUTPUT_OF[consumer],
      ...(speakerIds.length > 0 ? { speakerIds } : {}),
      way: MADE[consumer].way,
    })),
    you,
    event: waits,
    unmade: list
      .filter((r) => r.state === 'ready' && makes(r, 'nothing yet'))
      .map((r) => ({ text: NAME[r.consumer], keys: [key('unmade', r.consumer)] })),
  };
  return [work.now, work.you, work.event, work.unmade].some((l) => l.length > 0) ? work : undefined;
}

/** "23 February, in 7 weeks"; an event that is over is its date, with the year when it is another. */
const heading = (day: string, today: string, when: string | undefined): string =>
  when
    ? `${dayMonth(day)}, ${when}`
    : `${dayMonth(day)}${day.slice(0, 4) === today.slice(0, 4) ? '' : ` ${day.slice(0, 4)}`}`;

/** Every event with something on it: those to come by date, one with no date after them, then those that are over. */
export async function workList(d: {
  events: () => Promise<Event[]>;
  context: (e: Event) => Promise<RecordContext>;
  receipts: (e: Event) => ReceiptsState;
  now: Date;
}): Promise<EventWork[]> {
  const out: EventWork[] = [];
  for (const e of await d.events()) {
    const w = eventWork(await d.context(e), d.now, d.receipts(e));
    if (w) out.push(w);
  }
  return out.sort(
    (a, b) => Number(a.over) - Number(b.over) || (a.day ?? '9999').localeCompare(b.day ?? '9999'),
  );
}

// ---- what is new -------------------------------------------------------------------------------------------------

/** What was on the list, between runs (private/daily/state.json). */
export interface ListMemory {
  /** The local day `keys` is from: the last run of that day. */
  day: string;
  keys: string[];
  /** The list of the last run of an earlier day than that. Absent: there was none. */
  before?: string[];
}

/**
 * The list a run compares with is that of the last run of an EARLIER day, so that a second run by hand does not take
 * the marks away. Undefined before there is one: then nothing can be called new.
 */
export const comparedWith = (m: ListMemory | undefined, today: string): string[] | undefined =>
  m && m.day < today ? m.keys : m?.before;

export function remember(
  m: ListMemory | undefined,
  today: string,
  list: readonly EventWork[],
): ListMemory {
  const before = comparedWith(m, today);
  return {
    day: today,
    keys: list.flatMap((w) => [...w.now, ...w.you, ...w.event, ...w.unmade]).flatMap((l) => l.keys),
    ...(before ? { before } : {}),
  };
}

/** Not on the list of the last earlier day. Never so while there is no such list. */
export const isNew = (l: WorkLine, before: readonly string[] | undefined): boolean =>
  before !== undefined && l.keys.some((k) => !before.includes(k));

export function renderWork(
  list: readonly EventWork[],
  before: readonly string[] | undefined,
): string[] {
  // What waits on the event, or has nothing to make it, asks for nothing: it is never marked.
  const section = (title: string, lines: readonly WorkLine[], marked: boolean): string[] =>
    lines.length === 0
      ? []
      : [title, ...lines.map((l) => `  • ${l.text}${marked && isNew(l, before) ? ' (new)' : ''}`)];
  const together = (lines: readonly WorkLine[]): WorkLine[] =>
    lines.length === 0 ? [] : [{ text: lines.map((l) => l.text).join(', '), keys: [] }];
  return list.flatMap((w, i) => [
    ...(i > 0 ? [''] : []),
    w.heading,
    ...section('Can be done now', w.now, true),
    ...section('Waiting on you', w.you, true),
    ...section('Waiting on the event', together(w.event), false),
    ...section('Ready, and nothing produces it yet', together(w.unmade), false),
  ]);
}
