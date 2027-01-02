import type { Event } from '../../domain/event.schema.js';
import type { EventCandidate } from '../../domain/telegram.schema.js';
import { foldName } from '../../events/import-document.js';
import { utcToLocal } from '../../events/local-time.js';
import { dayMonth } from '../../events/readiness.js';

/**
 * M6: which event a note is about, in CODE (no model). An event is a candidate for each thing the note shares with it,
 * and each reason is shown to the organiser: an alias or the title in the note, the note's date being the event's day,
 * a name the event knows (its venue, a co-host, a speaker) in the note, or a name from the note in the event's own
 * notes ("NORVELA offered the room"). One event with the most reasons is the match; a tie, or nothing, is the
 * organiser's choice, with "New event" offered.
 */

export interface MatchableEvent {
  event: Event;
  /** The venue organisation's name, co-host names and speaker names: names this event is known by. */
  names: { kind: 'venue' | 'co-host' | 'speaker'; name: string }[];
}

interface MatchInput {
  note: string;
  /** The note's date, already derived from its span, YYYY-MM-DD. */
  day?: string;
  /** A month alone ("February", 1-12): a weak hint, used only when nothing stronger matches. */
  month?: number;
  /** Today, local YYYY-MM-DD: a month hint looks at upcoming events only. */
  today?: string;
  /** Names the model found in the note (venue, co-host, speaker): looked for in each event's own notes. */
  spans: string[];
  timeZone: string;
}

/**
 * `one`: the note's own words name one event, so it is proposed against without a question. `ask`: the note points at
 * these events, weakly (a month alone) or equally (a tie), in date order: the organiser is asked about one at a time.
 * `none`: nothing in the note points anywhere.
 */
export type MatchResult =
  | { kind: 'one'; candidate: EventCandidate }
  /** `closed`: they are closed events the note names, so an upcoming one may still be meant. */
  | { kind: 'ask'; candidates: EventCandidate[]; closed?: true }
  | { kind: 'none' };

export const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** `name` as whole words of `text`, accents and case folded. Names shorter than three letters never match. */
export function mentions(text: string, name: string): boolean {
  const n = foldName(name);
  if (n.length < 3) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(n)}(?![\\p{L}\\p{N}])`, 'u').test(
    foldName(text),
  );
}

/**
 * The closed events a note names outright, by title, alias or day, when it matches no open one. Never by a venue or a
 * speaker, which the next event may share; and always asked, never taken as the match.
 */
function closedNamed(input: MatchInput, events: readonly MatchableEvent[]): EventCandidate[] {
  return events.flatMap(({ event: e }) => {
    if (e.closedAt === undefined) return [];
    const day = e.date ? utcToLocal(e.date, input.timeZone).day : undefined;
    // "19 March" is read as the next one to come. Without its year in the note, it may be the one that was.
    const sameDay =
      day !== undefined &&
      input.day !== undefined &&
      (day === input.day ||
        (day.slice(5) === input.day.slice(5) && !input.note.includes(input.day.slice(0, 4))));
    const why = [
      ...(e.aliases ?? []).filter((a) => mentions(input.note, a)).map((a) => `its alias "${a}"`),
      ...(e.title.length >= 8 && mentions(input.note, e.title) ? ['its title'] : []),
      ...(sameDay ? [`its date, ${dayMonth(day)} ${day.slice(0, 4)}`] : []),
    ];
    return why.length > 0 ? [{ eventId: e._id, title: e.title, why: why.join('; ') }] : [];
  });
}

export function matchEvent(input: MatchInput, events: MatchableEvent[]): MatchResult {
  const scored: { c: EventCandidate; n: number; date?: string }[] = [];
  for (const { event: e, names } of events) {
    if (e.phase === 'cancelled' || e.phase === 'done' || e.closedAt !== undefined) continue;
    const why: string[] = [];
    for (const a of e.aliases ?? []) if (mentions(input.note, a)) why.push(`its alias "${a}"`);
    if (e.title.length >= 8 && mentions(input.note, e.title)) why.push('its title');
    if (input.day && e.date && utcToLocal(e.date, input.timeZone).day === input.day)
      why.push(`its date, ${dayMonth(input.day)}`);
    for (const { kind, name } of names)
      if (mentions(input.note, name)) why.push(`its ${kind}, ${name}`);
    if (e.notes)
      for (const s of input.spans)
        if (mentions(e.notes, s) && !names.some((x) => foldName(x.name) === foldName(s)))
          why.push(`its notes mention "${s}"`);
    if (why.length > 0)
      scored.push({
        c: { eventId: e._id, title: e.title, why: why.join('; ') },
        n: why.length,
        ...(e.date ? { date: e.date } : {}),
      });
  }
  const byDate = (
    a: { c: EventCandidate; date?: string },
    b: { c: EventCandidate; date?: string },
  ) => (a.date ?? '9999').localeCompare(b.date ?? '9999');
  if (scored.length > 0) {
    scored.sort((a, b) => b.n - a.n);
    const top = scored[0];
    const second = scored[1];
    if (top && (!second || top.n > second.n)) return { kind: 'one', candidate: top.c };
    return {
      kind: 'ask',
      candidates: scored
        .filter((x) => x.n === top?.n)
        .sort(byDate)
        .map((x) => x.c),
    };
  }
  const closed = closedNamed(input, events);
  if (closed.length > 0) return { kind: 'ask', candidates: closed, closed: true };
  // A month alone: the upcoming events in that month, asked about one at a time.
  if (input.month !== undefined) {
    const name = MONTH_NAMES[input.month - 1] ?? '';
    const inMonth = events
      .filter(
        ({ event: e }) =>
          e.phase !== 'cancelled' && e.phase !== 'done' && e.closedAt === undefined && e.date,
      )
      .map(({ event: e }) => ({ e, day: utcToLocal(e.date ?? '', input.timeZone).day }))
      .filter((x) => Number(x.day.slice(5, 7)) === input.month)
      .filter((x) => input.today === undefined || x.day >= input.today)
      .sort((a, b) => a.day.localeCompare(b.day));
    if (inMonth.length > 0)
      return {
        kind: 'ask',
        candidates: inMonth.map((x) => ({
          eventId: x.e._id,
          title: x.e.title,
          why:
            inMonth.length === 1
              ? `you wrote ${name}: ${dayMonth(x.day)} is the only upcoming ${name} event`
              : `you wrote ${name}: an upcoming ${name} event, on ${dayMonth(x.day)}`,
        })),
      };
  }
  return { kind: 'none' };
}
