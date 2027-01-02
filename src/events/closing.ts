import type { Event } from '../domain/event.schema.js';
import { MONTH_NAMES } from '../intake/note/event-match.js';
import { declareWrite } from '../record/provenance.js';
import { withUnset } from '../repositories/base.repository.js';
import type { EventAdmin } from './event-admin.js';
import { foldName } from './import-document.js';
import { utcToLocal } from './local-time.js';
import { closedOn, isOver, longDay } from './readiness.js';

/**
 * "close the 4 November event", "close 19 March", and the way back, "open the 4 November event": typed to the bot, read
 * in CODE, no model. It is done at once, with no buttons: nothing is deleted, and the answer says how to undo it.
 *
 * Closed is a date on the event (`closedAt`) BESIDE its phase, not a phase. A phase says what became of the event;
 * closed says what the organiser still wants to be asked. So opening has nothing to restore: the phase was never
 * touched. And a cancelled event is never closed: the one never happened, the other did.
 *
 * Only a whole message that is a verb and an event, and nothing else, is taken: "open the doors at 18:00" is a note.
 */

type Verb = 'close' | 'open';
interface Said {
  verb: Verb;
  /** What was said of the event, without "the" and "event". */
  name: string;
  /** It ended in "event" or "meetup": meant as one even when none is known by that name. */
  event: boolean;
  when?: { year?: number; month: number; day?: number };
}

const SENTENCE = /^(close|open|reopen)\s+(?:the\s+)?(.+?)(\s+(?:event|meetup))?[\s.!]*$/iu;
const MAX_LENGTH = 160;

const monthOf = (w: string): number =>
  MONTH_NAMES.findIndex((m) => {
    const full = m.toLowerCase();
    return w === full || w === full.slice(0, 3) || (w === 'sept' && full === 'september');
  }) + 1;

/** A day, or a month alone, with or without its year. Undefined unless ALL of it is one. */
function readWhen(text: string): Said['when'] {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (iso) return { year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]) };
  const out: { year?: number; month?: number; day?: number } = {};
  for (const w of text.toLowerCase().replace(/[,.]/g, ' ').split(/\s+/)) {
    if (w === '' || w === 'of') continue;
    const n = /^(\d{1,2})(?:st|nd|rd|th)?$/.exec(w);
    if (n && out.day === undefined) out.day = Number(n[1]);
    else if (/^20\d{2}$/.test(w) && out.year === undefined) out.year = Number(w);
    else if (monthOf(w) > 0 && out.month === undefined) out.month = monthOf(w);
    else return undefined;
  }
  return out.month === undefined ? undefined : { ...out, month: out.month };
}

export function readClosing(text: string): Said | undefined {
  const t = text.trim();
  const m = t.length > MAX_LENGTH || t.includes('\n') ? null : SENTENCE.exec(t);
  if (!m?.[1] || !m[2]) return undefined;
  const when = readWhen(m[2]);
  return {
    verb: m[1].toLowerCase() === 'close' ? 'close' : 'open',
    name: m[2],
    event: m[3] !== undefined || /^(?:event|meetup)$/i.test(m[2]),
    ...(when ? { when } : {}),
  };
}

/** A title without what the sentence takes off: "The Lisbon Meetup" is said "close the Lisbon meetup". */
const bare = (s: string): string =>
  foldName(s)
    .replace(/^the\s+/i, '')
    .replace(/[\s.!]+$/, '')
    .replace(/\s+(?:event|meetup)$/i, '');

/** Refused, in words for the organiser, by what the event is at the moment of the write. */
class ClosingRefused extends Error {}

export class Closing {
  constructor(
    private readonly d: {
      admin: Pick<EventAdmin, 'list' | 'patch'>;
      timeZone: string;
      now: () => Date;
    },
  ) {}

  /** The answer to send back; undefined when the message is not that sentence (it is a note). */
  async typed(text: string): Promise<string | undefined> {
    const said = readClosing(text);
    if (!said) return undefined;
    const all = await this.d.admin.list();
    const meant = all.filter((e) => this.isMeant(said, e));
    const nothing = `Nothing was ${said.verb === 'close' ? 'closed' : 'opened'}.`;
    if (meant.length === 0) {
      if (!said.when && !said.event) return undefined;
      return `I know no event ${said.when ? 'on' : 'called'} "${said.name}". ${nothing} Say its date, for example: ${said.verb} the 4 November event`;
    }
    const can = meant.filter((e) => this.refusal(said.verb, e) === undefined);
    const [event] = can;
    if (!event) return `${meant.map((e) => this.refusal(said.verb, e)).join('\n')}\n${nothing}`;
    if (can.length > 1)
      return `Which one? ${can.map((e) => this.label(e)).join(', or ')}? ${nothing} Say the day with its year, or the title.`;
    try {
      await declareWrite(
        { via: 'typed', source: { kind: 'typed', command: `Telegram: ${text.trim()}` } },
        () =>
          this.d.admin.patch(event._id, (cur) => {
            const no = this.refusal(said.verb, cur);
            if (no) throw new ClosingRefused(no);
            return said.verb === 'close'
              ? { closedAt: this.d.now().toISOString() }
              : withUnset({}, ['closedAt']);
          }),
      );
    } catch (err) {
      if (err instanceof ClosingRefused) return `${err.message}\n${nothing}`;
      throw err;
    }
    return said.verb === 'close'
      ? `Closed: ${this.label(event)}. It is off your list, and nothing more is asked for it. Everything recorded stays.\nThe wrong one? Send: ${this.toOpen(event, all)}`
      : `Open again: ${this.label(event)}. What it still needs is back on your list.`;
  }

  private day(e: Event): string | undefined {
    return e.date ? utcToLocal(e.date, this.d.timeZone).day : undefined;
  }

  private label(e: Event): string {
    const day = this.day(e);
    return `${e.title} (${day ? longDay(day) : 'no date'})`;
  }

  /** The sentence that opens it: by its day, or by its title when another event has that day. */
  private toOpen(e: Event, all: readonly Event[]): string {
    const day = this.day(e);
    return day && all.filter((x) => this.day(x) === day).length === 1
      ? `open the ${longDay(day)} event`
      : `open ${e.title}`;
  }

  private isMeant(said: Said, e: Event): boolean {
    if ([e.title, ...(e.aliases ?? [])].some((n) => bare(n) === bare(said.name))) return true;
    const day = this.day(e);
    if (!said.when || !day) return false;
    const [y, m, d] = day.split('-').map(Number);
    return (
      m === said.when.month &&
      (said.when.day === undefined || d === said.when.day) &&
      (said.when.year === undefined || y === said.when.year)
    );
  }

  /** Why it cannot be closed, or opened. Undefined: it can. */
  private refusal(verb: Verb, e: Event): string | undefined {
    const ctx = { event: e, timeZone: this.d.timeZone };
    const what = this.label(e);
    const closed = closedOn(ctx);
    if (verb === 'open') return closed ? undefined : `${what} is not closed.`;
    if (e.phase === 'cancelled')
      return `${what} is cancelled: it never happened, and nothing is owed for it.`;
    if (closed) return `${what} is already closed, since ${closed}.`;
    if (isOver(ctx, this.d.now())) return undefined;
    const day = this.day(e);
    if (!day) return `${what}: I cannot tell that it has happened.`;
    if (day === utcToLocal(this.d.now().toISOString(), this.d.timeZone).day)
      return `${what} is today: it can be closed from tomorrow.`;
    return `${what} has not happened yet. One that is not going to happen is cancelled, not closed: npm run events -- cancel ${e._id} --reason "..."`;
  }
}
