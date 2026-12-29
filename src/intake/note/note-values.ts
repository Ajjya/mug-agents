/**
 * M6: from a span of the organiser's note to the value the record stores. The VERBATIM rule applies to the span (it is
 * checked against the note before anything here runs); the stored value is derived from it, in code, and shown beside
 * it for confirmation. Nothing is guessed: a span that does not say one thing unambiguously is refused, with why.
 */

export type Parsed<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      why: string;
      /** The span reads more than one way: each reading, the first the one to propose. */
      alternatives?: T[];
      /** A month alone ("February"): not a date, but it can say which event the note is about. */
      month?: number;
    };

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
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

function monthOf(word: string): number | undefined {
  const w = word.toLowerCase().replace(/\.$/, '');
  if (w.length < 3) return undefined;
  const i = MONTHS.findIndex((m) => m.startsWith(w) && (w.length >= 3 || m === w));
  return i < 0 ? undefined : i + 1;
}
function weekdayOf(word: string): number | undefined {
  const w = word.toLowerCase().replace(/[.,]$/, '');
  if (w.length < 3) return undefined;
  const i = WEEKDAYS.findIndex((d) => d.startsWith(w));
  return i < 0 ? undefined : i;
}
const two = (n: number): string => String(n).padStart(2, '0');
function validDay(y: number, m: number, d: number): string | undefined {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d
    ? `${String(y)}-${two(m)}-${two(d)}`
    : undefined;
}

/**
 * "23 Feb", "Feb 23rd", "Tuesday 23 February 2027", "2027-02-23" -> YYYY-MM-DD. Without a year: the first such day not
 * more than a week before the note was written (a note about last Tuesday keeps that year). A numeric form is taken
 * when it reads one way ("23/02") and offered both ways when it does not ("03/04"). A month alone is not a date but is
 * returned (`month`) to say which event the note is about. A weekday that does not match the date is refused.
 */
export function parseNoteDay(span: string, writtenOn: string): Parsed<string> {
  const s = span.trim();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (iso) {
    const d = validDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    return d ? { ok: true, value: d } : { ok: false, why: `"${s}" is not a calendar date` };
  }
  const numeric = /^(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2}|\d{4}))?$/.exec(s);
  if (numeric) return numericDay(s, numeric, writtenOn);
  const words = s
    .replace(/,/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0 && !/^(on|the|of)$/i.test(w));
  let day: number | undefined;
  let month: number | undefined;
  let year: number | undefined;
  let weekday: number | undefined;
  for (const w of words) {
    const num = /^(\d{1,4})(st|nd|rd|th)?$/i.exec(w);
    if (num) {
      const n = Number(num[1]);
      if (num[1] !== undefined && num[1].length === 4) year = n;
      else if (day === undefined && n >= 1 && n <= 31) day = n;
      else return { ok: false, why: `"${s}": cannot tell which number is the day` };
      continue;
    }
    const m = monthOf(w);
    if (m !== undefined && month === undefined) {
      month = m;
      continue;
    }
    const wd = weekdayOf(w);
    if (wd !== undefined && weekday === undefined) {
      weekday = wd;
      continue;
    }
    return { ok: false, why: `"${s}": "${w}" is not part of a date` };
  }
  if (day === undefined && month !== undefined && year === undefined)
    return { ok: false, why: `"${s}" is a month, not a day`, month };
  if (day === undefined || month === undefined)
    return { ok: false, why: `"${s}" does not name a day and a month` };
  const value = year !== undefined ? validDay(year, month, day) : nearest(day, month, writtenOn);
  if (!value) return { ok: false, why: `"${s}" is not a calendar date` };
  if (weekday !== undefined && new Date(`${value}T00:00:00Z`).getUTCDay() !== weekday) {
    const actual = WEEKDAYS[new Date(`${value}T00:00:00Z`).getUTCDay()] ?? '';
    return {
      ok: false,
      why: `"${s}": ${value} is a ${actual[0]?.toUpperCase() ?? ''}${actual.slice(1)}, not the weekday written`,
    };
  }
  return { ok: true, value };
}

/** A year-less day and month, the first such day not more than a week before the note. */
function nearest(day: number, month: number, writtenOn: string): string | undefined {
  const written = Date.parse(`${writtenOn}T00:00:00Z`);
  const y0 = Number(writtenOn.slice(0, 4));
  for (const y of [y0 - 1, y0, y0 + 1]) {
    const d = validDay(y, month, day);
    if (d && Date.parse(`${d}T00:00:00Z`) >= written - 7 * 86_400_000) return d;
  }
  return undefined;
}

/**
 * "23/02" has one reading (there is no 23rd month): taken. "03/04" has two: both are offered, day first (as written in
 * Portugal), and the organiser picks one. Day and month are never guessed.
 */
function numericDay(s: string, m: RegExpExecArray, writtenOn: string): Parsed<string> {
  const a = Number(m[1]);
  const b = Number(m[2]);
  const y = m[3] === undefined ? undefined : Number(m[3].length === 2 ? `20${m[3]}` : m[3]);
  const at = (day: number, month: number): string | undefined =>
    y === undefined ? nearest(day, month, writtenOn) : validDay(y, month, day);
  const readings = [at(a, b), at(b, a)].filter((d): d is string => d !== undefined);
  const unique = [...new Set(readings)];
  if (unique.length === 0) return { ok: false, why: `"${s}" is not a calendar date` };
  if (unique.length === 1) return { ok: true, value: unique[0] ?? '' };
  return { ok: false, why: `"${s}" reads two ways`, alternatives: unique };
}

/**
 * "18:30", "18h30", "18h", "6.30pm", "6pm", "09:00" -> HH:MM. An hour from 1 to 11 with no am/pm and no leading zero
 * ("6:30") is not guessed: both readings come back, the evening one first, for the organiser to pick.
 */
export function parseClock(span: string): Parsed<string> {
  const s = span
    .trim()
    .toLowerCase()
    .replace(/^at\s+/, '');
  const m = /^(\d{1,2})(?:[:.h](\d{2}))?\s*(am|pm|h)?$/.exec(s);
  if (!m) return { ok: false, why: `"${span.trim()}" is not a time of day` };
  const rawHour = m[1] ?? '';
  let h = Number(rawHour);
  const min = m[2] === undefined ? 0 : Number(m[2]);
  const suffix = m[3];
  if (min > 59) return { ok: false, why: `"${span.trim()}" is not a time of day` };
  if (suffix === 'am' || suffix === 'pm') {
    if (h < 1 || h > 12) return { ok: false, why: `"${span.trim()}" is not a time of day` };
    if (suffix === 'pm' && h !== 12) h += 12;
    if (suffix === 'am' && h === 12) h = 0;
  } else {
    if (h > 23) return { ok: false, why: `"${span.trim()}" is not a time of day` };
    const explicit = rawHour.length === 2 || h === 0 || h >= 12;
    if (!explicit)
      return {
        ok: false,
        why: `"${span.trim()}" reads two ways`,
        // A meetup is in the evening far more often: that reading is proposed first, and the organiser confirms it.
        alternatives: [`${two(h + 12)}:${two(min)}`, `${two(h)}:${two(min)}`],
      };
  }
  return { ok: true, value: `${two(h)}:${two(min)}` };
}

/** "50 people", "up to 60" -> 50, 60. One number, positive; a range ("40-50") is refused. */
export function parseCount(span: string): Parsed<number> {
  const nums = [...span.matchAll(/\d+/g)].map((m) => Number(m[0]));
  if (nums.length !== 1 || (nums[0] ?? 0) <= 0)
    return { ok: false, why: `"${span.trim()}": not one number of people` };
  return { ok: true, value: nums[0] ?? 0 };
}

/** "30 min", "45 minutes", "1h", "1.5 hours", "30" -> minutes. */
export function parseMinutes(span: string): Parsed<number> {
  const s = span.trim().toLowerCase();
  const hours = /^(\d+(?:[.,]\d+)?)\s*(h|hr|hrs|hour|hours)$/.exec(s);
  if (hours)
    return { ok: true, value: Math.round(Number((hours[1] ?? '').replace(',', '.')) * 60) };
  const mins = /^(\d{1,3})\s*(m|min|mins|minute|minutes)?$/.exec(s);
  if (mins) return { ok: true, value: Number(mins[1]) };
  return { ok: false, why: `"${span.trim()}" is not a length of time` };
}

/** The words `parseFood` reads as "no food": a negation cue among them is the value, not a reason to hold it. */
export const FOOD_NEGATION = /^(?:no|not|without|none|nothing)$/i;

/** "pizza and drinks on them" -> true; "no food" -> false. */
export function parseFood(span: string): Parsed<boolean> {
  return { ok: true, value: !/\b(no|not|without|none|nothing)\b/i.test(span) };
}

/** M9: per field, the cue words its parser itself reads (only food's does). Every other cue holds the value. */
export const PARSER_READS: Partial<Record<string, RegExp>> = { foodProvided: FOOD_NEGATION };

/** An email lower-cased; a phone number with its own spacing kept, trimmed. */
export function normaliseDetail(kind: 'email' | 'phone', span: string): string {
  return kind === 'email' ? span.trim().toLowerCase() : span.trim();
}
