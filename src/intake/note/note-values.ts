import { foldForName } from '../../domain/event-identity.js';
import { distance } from './guards.js';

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
      /** What each reading means, in words, when the value alone does not say it. */
      labels?: string[];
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

const MESES = [
  'janeiro',
  'fevereiro',
  'marco',
  'abril',
  'maio',
  'junho',
  'julho',
  'agosto',
  'setembro',
  'outubro',
  'novembro',
  'dezembro',
];
const DIAS = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];

/** The place of a word in one of the lists: its start ("Feb", "fev"), or one it is a typo or two from ("Febuary"). */
function placeOf(word: string, lists: readonly (readonly string[])[]): number | undefined {
  const w = foldForName(word)
    .replace(/feira$/, '')
    .replace(/[^a-z]/g, '');
  if (w.length < 3) return undefined;
  for (const l of lists) {
    const i = l.findIndex((x) => x.startsWith(w));
    if (i >= 0) return i;
  }
  if (w.length < 5) return undefined;
  // Two letters swapped ("Teusday") is one slip, not two.
  const letters = (x: string): string => Array.from(x).sort().join('');
  const near = lists
    .flatMap((l) => l.map((x, i) => ({ i, d: letters(x) === letters(w) ? 1 : distance(w, x) })))
    .filter((x) => x.d <= (w.length >= 7 ? 2 : 1))
    .sort((x, y) => x.d - y.d);
  const best = near.filter((x) => x.d === near[0]?.d).map((x) => x.i);
  return new Set(best).size === 1 ? best[0] : undefined;
}
const monthOf = (word: string): number | undefined => {
  const i = placeOf(word, [MONTHS, MESES]);
  return i === undefined ? undefined : i + 1;
};
const weekdayOf = (word: string): number | undefined => placeOf(word, [WEEKDAYS, DIAS]);
const two = (n: number): string => String(n).padStart(2, '0');
function validDay(y: number, m: number, d: number): string | undefined {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d
    ? `${String(y)}-${two(m)}-${two(d)}`
    : undefined;
}

const DAY_MS = 86_400_000;
const plusDays = (day: string, n: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const weekdayIn = (day: string): number => new Date(`${day}T00:00:00Z`).getUTCDay();
const capital = (w: string): string => `${w[0]?.toUpperCase() ?? ''}${w.slice(1)}`;
const RELATIVE: Record<string, number> = {
  today: 0,
  tonight: 0,
  hoje: 0,
  tomorrow: 1,
  amanha: 1,
  'day after tomorrow': 2,
};

/**
 * "23 Feb", "23Feb", "Feb 23rd", "Tuesday 23 February 2027", "23 Feb 27", "23 de fevereiro", "2027-02-23", "20270223",
 * "tomorrow" -> YYYY-MM-DD. Without a year: the first such day not more than a week before the note was written (a note
 * about last Tuesday keeps that year). A numeric form is taken when it reads one way ("23/02") and offered both ways
 * when it does not ("03/04"). "The 23rd" and "next Tuesday" do not say which one: the next two are offered, and the
 * event's own day (`current`) first when it is one of those. A month alone is not a date but is returned (`month`) to
 * say which event the note is about. A weekday that does not match the date is refused.
 */
export function parseNoteDay(span: string, writtenOn: string, current?: string): Parsed<string> {
  // "23 Feb at 18:00": the time is read on its own.
  const s = span.trim().replace(/,?\s+(?:at|from|às)\s+\d.*$/i, '');
  const not = (why: string): Parsed<string> => ({ ok: false, why: `"${s}"${why}` });
  const iso = /^(\d{4})([-/.]?)(\d{1,2})\2(\d{1,2})$/.exec(s);
  if (iso && (iso[2] !== '' || /^20\d{6}$/.test(s))) {
    const d = validDay(Number(iso[1]), Number(iso[3]), Number(iso[4]));
    return d ? { ok: true, value: d } : not(' is not a calendar date');
  }
  const relative = RELATIVE[foldForName(s).replace(/^the /, '')];
  if (relative !== undefined) return { ok: true, value: plusDays(writtenOn, relative) };
  const ahead =
    /^(?:in (\d{1,2}|an?) (day|week)s?(?:['’]?s?['’]? time)?|(\d{1,2}|an?) (day|week)s? from (?:now|today))$/i.exec(
      numbersInWords(s),
    );
  if (ahead) {
    const n = Number(ahead[1] ?? ahead[3]) || 1;
    const week = (ahead[2] ?? ahead[4])?.toLowerCase() === 'week';
    return { ok: true, value: plusDays(writtenOn, week ? n * 7 : n) };
  }
  const words = s
    .replace(/(\d)(?!(?:st|nd|rd|th)\b)(\p{L})/giu, '$1 $2')
    .replace(/(\p{L})(\d)/gu, '$1 $2')
    .replace(/[,'’]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0 && !/^(on|the|of|de|do|da|dia|no|na|em)$/i.test(w));
  let day: number | undefined;
  let month: number | undefined;
  let year: number | undefined;
  let weekday: number | undefined;
  let numeric: RegExpExecArray | undefined;
  let ordinal = /\b(?:the|dia)\s+\d/i.test(s);
  let which: 'next' | 'this' | undefined;
  for (const w of words) {
    const form = /^(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2}|\d{4}))?$/.exec(w);
    if (form && !numeric && day === undefined && month === undefined) {
      numeric = form;
      continue;
    }
    const num = /^(\d{1,4})(st|nd|rd|th)?\.?$/i.exec(w);
    if (num && !numeric) {
      const n = Number(num[1]);
      if (num[2]) ordinal = true;
      if (num[1]?.length === 4) year = n;
      else if (day === undefined && n >= 1 && n <= 31) day = n;
      // "23 Feb 27": a year, when it is one still to come.
      else if (
        month !== undefined &&
        year === undefined &&
        num[1]?.length === 2 &&
        !num[2] &&
        2000 + n >= Number(writtenOn.slice(0, 4))
      )
        year = 2000 + n;
      else return not(': cannot tell which number is the day');
      continue;
    }
    if (/^(next|this|coming)$/i.test(w) && !which) {
      which = w.toLowerCase() === 'next' ? 'next' : 'this';
      continue;
    }
    // A weekday first: "sex", "ter" and "qua" begin no month, and "mar" no weekday.
    const wd = weekdayOf(w);
    if (wd !== undefined && weekday === undefined) {
      weekday = wd;
      continue;
    }
    const m = monthOf(w);
    if (m !== undefined && month === undefined && !numeric) {
      month = m;
      continue;
    }
    return not(`: "${w}" is not part of a date`);
  }
  if (numeric) return onWeekday(s, numericDay(s, numeric, writtenOn), weekday);
  if (day === undefined && month !== undefined && year === undefined && weekday === undefined)
    return { ok: false, why: `"${s}" is a month, not a day`, month };
  if (month === undefined && year === undefined) {
    if (day === undefined && weekday !== undefined) {
      const first = plusDays(writtenOn, ((weekday - weekdayIn(writtenOn) + 6) % 7) + 1);
      if (which === 'this') return { ok: true, value: first };
      return oneOf(s, [first, plusDays(first, 7)], which ? undefined : current, (d) =>
        weekdayIn(d) === weekday ? d : undefined,
      );
    }
    if (day !== undefined && !which && (ordinal || weekday !== undefined)) {
      const fits = (d: string): string | undefined =>
        Number(d.slice(8)) === day && (weekday === undefined || weekdayIn(d) === weekday)
          ? d
          : undefined;
      const next = Array.from({ length: 366 }, (_, i) => fits(plusDays(writtenOn, i)))
        .filter((d): d is string => d !== undefined)
        .slice(0, 2);
      return next.length > 0 ? oneOf(s, next, current, fits) : not(' is not a calendar date');
    }
  }
  if (day === undefined || month === undefined || which)
    return not(' does not name a day and a month');
  const value = year !== undefined ? validDay(year, month, day) : nearest(day, month, writtenOn);
  if (!value) return not(' is not a calendar date');
  return onWeekday(s, { ok: true, value }, weekday);
}

/** A day that names no month or date of its own: the coming ones, and the event's own when it is one of those. */
function oneOf(
  s: string,
  days: string[],
  current: string | undefined,
  fits: (d: string) => string | undefined,
): Parsed<string> {
  const own = current === undefined ? undefined : fits(current);
  return {
    ok: false,
    why: `"${s}" does not say which one`,
    alternatives: [...new Set([...(own ? [own] : []), ...days])],
  };
}

/** The weekday written beside a date has to be that date's; of two readings, it chooses. */
function onWeekday(s: string, d: Parsed<string>, weekday: number | undefined): Parsed<string> {
  if (weekday === undefined) return d;
  const days = d.ok ? [d.value] : (d.alternatives ?? []);
  const fit = days.filter((x) => weekdayIn(x) === weekday);
  if (fit[0] !== undefined && fit.length === 1) return { ok: true, value: fit[0] };
  if (fit.length > 1 || days[0] === undefined) return d;
  return {
    ok: false,
    why: `"${s}": ${days[0]} is a ${capital(WEEKDAYS[weekdayIn(days[0])] ?? '')}, not the weekday written`,
  };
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
 * "50 people", "up to 60", "1,000", "fifty" -> 50, 60, 1000, 50. One number, positive. A range ("40-50") reads two ways:
 * both ends are offered, the larger first (a capacity is how many fit).
 */
export function parseCount(span: string): Parsed<number> {
  // Written in digits, a word beside them is not another number ("50 people in one room").
  const s = (/\d/.test(span) ? span : numbersInWords(span))
    // "1,000", "1.000", "1 000": thousands, never decimals of a person.
    .replace(/(?<![\d.,])(\d{1,3})(?:[.,\s]\d{3})+(?![\d.,]*\d)/g, (m) => m.replace(/\D/g, ''));
  const nums = [...s.matchAll(/\d+/g)].map((m) => Number(m[0]));
  const [a = 0, b = 0] = nums;
  if (nums.length === 1 && a > 0) return { ok: true, value: a };
  const why = `"${span.trim()}": not one number of people`;
  if (nums.length === 2 && a > 0 && b > a && /\d\s*(?:[-–—/]|to|or|and)\s*\d/i.test(s))
    return { ok: false, why, alternatives: [b, a] };
  return { ok: false, why };
}

/** More people than a meetup holds. Above it a capacity is more likely a slip ("1,000", "500") than a fact. */
const USUAL_MOST = 200;
/** Asked before it is written, unless the venue is stored as holding that many. */
export const isUnlikelyCapacity = (n: number, venueHolds?: number): boolean =>
  n > USUAL_MOST && !(venueHolds !== undefined && venueHolds >= n);

/** "30 min", "45 minutes", "1h", "1h30", "1:30", "half an hour", "20+10 min", "30'", "about 30 min", "30" -> minutes. */
export function parseMinutes(span: string): Parsed<number> {
  const why = `"${span.trim()}" is not a length of time`;
  const s = numbersInWords(span.toLowerCase())
    .trim()
    .replace(/^(?:(?:for|about|around|approx\.?|circa|roughly|some|~|max\.?|up to)\s*)+/, '')
    .replace(/[\s.]*(?:\b(?:long|talk|slot|session|each|max|or so))*[\s.]*$/, '')
    .replace(/\bhalf (?:an )?hour\b/, '30 min')
    .replace(/\b(?:an|a) (?=hour\b)/, '1 ')
    .replace(/^(\d+) (hours?) and a half$/, '$1.5 $2')
    .replace(/^(\d+) and a half (hours?)$/, '$1.5 $2')
    .replace(/(\d)-(?=(?:min|hour))/, '$1 ')
    .replace(/[′’]/g, "'");
  const taken = (n: number): Parsed<number> =>
    n > 0 ? { ok: true, value: n } : { ok: false, why };
  const both =
    /^(\d{1,2})\s*(?::|h|hrs?|hours?)\s*(?:and\s*)?(\d{1,2})\s*(?:m|mins?|minutes?|')?$/.exec(s);
  if (both && Number(both[2]) < 60) return taken(Number(both[1]) * 60 + Number(both[2]));
  const hours = /^(\d+(?:[.,]\d+)?)\s*(?:h|hrs?|hours?)$/.exec(s);
  if (hours) return taken(Math.round(Number((hours[1] ?? '').replace(',', '.')) * 60));
  const mins = /^(\d{1,3})\s*(?:m|mins?|minutes?|')?$/.exec(s);
  if (mins) return taken(Number(mins[1]));
  // "20+10 min": the talk and its questions. The record has one length, so which one it is gets asked.
  const plus =
    /^(\d{1,3})\s*(?:m|mins?|minutes?|')?\s*(?:\+|plus)\s*(\d{1,3})\s*(?:m|mins?|minutes?|')?\s*(?:(?:for|of)\s+)?(?:q\s?(?:&|and|\+)?\s?a|questions)?$/.exec(
      s,
    );
  const [talk, questions] = [Number(plus?.[1] ?? 0), Number(plus?.[2] ?? 0)];
  if (talk > 0 && questions > 0)
    return {
      ok: false,
      why,
      alternatives: [talk, talk + questions],
      labels: [
        `${String(talk)} minutes, the talk alone`,
        `${String(talk + questions)} minutes, with ${String(questions)} for questions`,
      ],
    };
  const range =
    /^(\d{1,3})\s*(?:m|mins?|minutes?)?\s*(?:[-–—/]|to|or)\s*(\d{1,3})\s*(?:m|mins?|minutes?|')$/.exec(
      s,
    );
  const [a, b] = [Number(range?.[1] ?? 0), Number(range?.[2] ?? 0)];
  if (a > 0 && b > a) return { ok: false, why, alternatives: [a, b] };
  return { ok: false, why };
}

const UNITS =
  'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(
    ' ',
  );
const TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const NUMBER_WORD = `(?:${[...UNITS, ...TENS].join('|')})`;
const NUMBER_WORDS = new RegExp(
  String.raw`\b(?:(?:an?|${NUMBER_WORD})\s+hundred(?:\s+(?:and\s+)?${NUMBER_WORD}(?:[-\s]${NUMBER_WORD})?)?|${NUMBER_WORD}(?:[-\s]${NUMBER_WORD})?)\b`,
  'gi',
);
/** "a hundred and twenty" -> "120". */
function numbersInWords(span: string): string {
  return span.replace(NUMBER_WORDS, (m) => {
    let n = 0;
    for (const w of m.toLowerCase().split(/[-\s]+/)) {
      if (w === 'hundred') n = Math.max(n, 1) * 100;
      else if (UNITS.includes(w)) n += UNITS.indexOf(w) + 1;
      else if (TENS.includes(w)) n += (TENS.indexOf(w) + 2) * 10;
    }
    return String(n);
  });
}

/** The words `parseFood` reads as "no food": a negation cue among them is the value, not a reason to hold it. */
const FOOD_NEGATION = /^(?:no|not|without|none|nothing)$/i;

/** "pizza and drinks on them" -> true; "no food" -> false. */
export function parseFood(span: string): Parsed<boolean> {
  return { ok: true, value: !/\b(no|not|without|none|nothing)\b/i.test(span) };
}

/** M9: per field, the cue words its parser itself reads (only food's does). Every other cue holds the value. */
export const PARSER_READS: Partial<Record<string, RegExp>> = {
  foodProvided: FOOD_NEGATION,
  // A title is taken as it is: "Why Not SQL" says nothing about the talk.
  talkTitle: /./,
};

/** An email lower-cased; a phone number with its own spacing kept, trimmed. */
export function normaliseDetail(kind: 'email' | 'phone', span: string): string {
  return kind === 'email' ? span.trim().toLowerCase() : span.trim();
}
