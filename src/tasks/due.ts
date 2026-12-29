/**
 * M4c section 6: a deadline's WORDS (verbatim from the message, chosen by the model) become a date here, in code,
 * or not at all. Never a guess: an expression this cannot read with certainty is unresolved, the task has no due
 * date, and the expression is reported so the resolver can grow from real cases.
 *
 * Calendar days are the organiser's (EVENT_TIME_ZONE). A resolved due date is the END of that local day.
 */

export type DueResolution =
  | { resolved: true; dueAt: string; from: 'message' | 'event' }
  | { resolved: false; reason: 'no linked event' | 'not understood' };

export interface DueContext {
  /** When the asking message was received (ISO). */
  messageDate: string;
  timeZone: string;
  /** The linked event's date (ISO), when the message is linked to an event that has one. */
  eventDate?: string;
}

interface Day {
  y: number;
  m: number; // 1-12
  d: number;
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

/** A weekday or month name, full or abbreviated to at least three letters ("Fri", "Sept", "Dec."). */
function nameIndex(word: string, names: readonly string[]): number {
  const w = word.toLowerCase().replace(/\.$/, '');
  if (w.length < 3) return -1;
  return names.findIndex((n) => n.startsWith(w) && (w.length >= 3 || n === w));
}

function localDay(iso: string, timeZone: string): Day {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(iso));
  const get = (t: string): number => Number(parts.find((p) => p.type === t)?.value);
  return { y: get('year'), m: get('month'), d: get('day') };
}

const toUtc = (day: Day): number => Date.UTC(day.y, day.m - 1, day.d);
const fromUtc = (ms: number): Day => {
  const x = new Date(ms);
  return { y: x.getUTCFullYear(), m: x.getUTCMonth() + 1, d: x.getUTCDate() };
};
const addDays = (day: Day, n: number): Day => fromUtc(toUtc(day) + n * 86_400_000);
const weekday = (day: Day): number => new Date(toUtc(day)).getUTCDay();
const isValid = (day: Day): boolean => {
  const back = fromUtc(toUtc(day));
  return back.y === day.y && back.m === day.m && back.d === day.d;
};

/** 23:59:59.999 on this local day, as a UTC instant. */
export function endOfLocalDay(day: Day, timeZone: string): string {
  const guess = Date.UTC(day.y, day.m - 1, day.d, 23, 59, 59, 999);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(guess));
  const get = (t: string): number => Number(parts.find((p) => p.type === t)?.value);
  const asLocal = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
    999,
  );
  return new Date(guess - (asLocal - guess)).toISOString();
}

const EVENT_WORDS = '(?:the |our |your )?(?:event|meetup|mug|meet-up)';

/** "by Friday at 5pm," -> "friday": lower-cased, a time of day and trailing filler and punctuation removed. */
function normalise(expression: string): string {
  return (
    expression
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[.,;:!?)]+$/, '')
      .replace(/\s+at the latest$/, '')
      // A time of day ("at 5pm", "17:00 CET") says nothing about the day.
      .replace(
        /,?\s+(?:at\s+)?(?:\d{1,2}:\d{2}\s*(?:am|pm)?|\d{1,2}\s*(?:am|pm))(?:\s+[a-z]{2,4})?$/,
        '',
      )
      .trim()
  );
}

const PREFIX = /^(?:(?:no later than|latest by|on or before|by|before|until|till|due|on)\s+)+/;

function resolveEventRelative(
  text: string,
  eventDate: string | undefined,
  tz: string,
): DueResolution | null {
  const within = new RegExp(
    `^(?:within|in the) (\\d{1,2}) (?:business |working )?days? (?:of|after|following) ${EVENT_WORDS}$`,
  ).exec(text);
  const daysBefore = new RegExp(`^(?:at least )?(\\d{1,2}) days? before ${EVENT_WORDS}$`).exec(
    text,
  );
  const before = new RegExp(`^(?:before|ahead of|prior to) ${EVENT_WORDS}$`).exec(text);
  const dayOf = new RegExp(`^(?:on|by) the day of ${EVENT_WORDS}$`).exec(text);
  if (!within && !daysBefore && !before && !dayOf) return null;
  // Business days are not calendar days; resolving them needs a calendar this does not have.
  if (within && /business|working/.test(text)) return { resolved: false, reason: 'not understood' };
  if (eventDate === undefined) return { resolved: false, reason: 'no linked event' };
  const ev = localDay(eventDate, tz);
  const day = within
    ? addDays(ev, Number(within[1]))
    : daysBefore
      ? addDays(ev, -Number(daysBefore[1]))
      : before
        ? addDays(ev, -1)
        : ev;
  return { resolved: true, dueAt: endOfLocalDay(day, tz), from: 'event' };
}

/** A calendar date in words: "12 December", "December 12th", "12th of Dec 2026", "Friday, 12 December". */
function explicitDate(text: string, msg: Day): Day | null | 'mismatch' {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (iso) {
    const day = { y: Number(iso[1]), m: Number(iso[2]), d: Number(iso[3]) };
    return isValid(day) ? day : null;
  }
  let rest = text;
  let named = -1;
  const lead = /^([a-z]+\.?),? (.*)$/.exec(rest);
  if (
    lead?.[1] !== undefined &&
    lead[2] !== undefined &&
    nameIndex(lead[1], WEEKDAYS) >= 0 &&
    /\d/.test(lead[2])
  ) {
    named = nameIndex(lead[1], WEEKDAYS);
    rest = lead[2].replace(/^the /, '');
  }
  const dm = /^(\d{1,2})(?:st|nd|rd|th)?(?: of)? ([a-z]+\.?)(?:,? (\d{4}))?$/.exec(rest);
  const md = /^([a-z]+\.?) (\d{1,2})(?:st|nd|rd|th)?(?:,? (\d{4}))?$/.exec(rest);
  let d: number;
  let monthWord: string;
  let year: string | undefined;
  if (dm?.[1] !== undefined && dm[2] !== undefined) {
    [d, monthWord, year] = [Number(dm[1]), dm[2], dm[3]];
  } else if (md?.[1] !== undefined && md[2] !== undefined) {
    [monthWord, d, year] = [md[1], Number(md[2]), md[3]];
  } else return null;
  const m = nameIndex(monthWord, MONTHS) + 1;
  if (m === 0) return null;
  let day: Day = { y: year === undefined ? msg.y : Number(year), m, d };
  if (!isValid(day)) return null;
  // No year: the occurrence that is not more than a week behind the message (an overdue deadline stays this
  // year); anything earlier is next year's ("by 5 January", written on 20 December).
  if (year === undefined && toUtc(day) < toUtc(addDays(msg, -7))) day = { ...day, y: day.y + 1 };
  if (named >= 0 && weekday(day) !== named) return 'mismatch';
  return day;
}

function resolveMessageRelative(text: string, msg: Day): Day | null {
  const t = text.replace(PREFIX, '').replace(/^the /, '').trim();
  if (/^(?:today|tonight|end of (?:the )?day|(?:the )?eod|cob|close of business)$/.test(t))
    return msg;
  if (/^tomorrow$/.test(t)) return addDays(msg, 1);
  const wd = /^(?:this )?([a-z]+\.?)$/.exec(t);
  if (wd?.[1] !== undefined && nameIndex(wd[1], WEEKDAYS) >= 0) {
    const target = nameIndex(wd[1], WEEKDAYS);
    return addDays(msg, (target - weekday(msg) + 7) % 7);
  }
  if (/^end of (?:this |the )?week$/.test(t)) {
    // The working week: its Friday. Written on a weekend, "this week" has no certain meaning.
    const w = weekday(msg);
    return w >= 1 && w <= 5 ? addDays(msg, 5 - w) : null;
  }
  if (/^end of (?:this |the )?month$/.test(t)) {
    const firstOfNext =
      msg.m === 12 ? { y: msg.y + 1, m: 1, d: 1 } : { y: msg.y, m: msg.m + 1, d: 1 };
    return addDays(firstOfNext, -1);
  }
  const date = explicitDate(t, msg);
  return date === 'mismatch' ? null : date;
}

export function resolveDue(expression: string, ctx: DueContext): DueResolution {
  const text = normalise(expression);
  const event =
    resolveEventRelative(text, ctx.eventDate, ctx.timeZone) ??
    resolveEventRelative(
      text.replace(/^(?:by|no later than|latest by) /, ''),
      ctx.eventDate,
      ctx.timeZone,
    );
  if (event) return event;
  const day = resolveMessageRelative(text, localDay(ctx.messageDate, ctx.timeZone));
  return day === null
    ? { resolved: false, reason: 'not understood' }
    : { resolved: true, dueAt: endOfLocalDay(day, ctx.timeZone), from: 'message' };
}
