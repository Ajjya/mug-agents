/**
 * A time of day as it is typed on a phone: "18:00", "18-00", "18.00", "18h", "18h00", "1800", "18", "6pm", "6 pm",
 * "18-20". Reading is generous, writing is not: what is read is shown and confirmed before anything is stored.
 *
 * The words around it decide. A bare number is a time only when the note says so ("at 18", "until 20"). A hyphen
 * between two numbers is a range ("18-20") unless "start" or "at" stands before it ("start at 18-20" is 18:20). Where
 * the note leaves it open, both readings come back and the organiser is asked.
 */

export interface TimeReading {
  start: string;
  /** Set when it is a range. */
  end?: string;
}
export type ReadTime =
  | { ok: true; reading: TimeReading; words: string; at: number }
  | { ok: false; words: string; at: number; readings: TimeReading[] }
  | { ok: false; why: string };

const HOURS = 'one two three four five six seven eight nine ten eleven twelve'.split(' ');
const T = String.raw`(?:\d{4}|\d{1,2}(?:[:.h]\d{2}(?:m(?![a-z]))?)?)(?:ish\b|\s?(?:[ap]\.m\.|[ap]m\b|h(?:rs?|ours)?\b))?|(?:half|quarter)\s(?:past|to)\s(?:${HOURS.join('|')}|\d{1,2})\b|(?:${HOURS.join('|')}|\d{1,2})\s?o['’]?clock\b|noon\b|midday\b|midnight\b`;
const EXPRESSION = new RegExp(
  String.raw`(?<![\p{L}\d]|\d[.,:/-])(${T})(?:(\s?[-–—]\s?|\s(?:to|until|till|and)\s)(${T}))?(?![\p{L}\d]|[:/.,-]\d)`,
  'giu',
);
/** Straight after the number: it counts something else, or it is a day. */
const COUNTS =
  /^\s*(?:people|pax|persons?|guests?|seats?|attendees|places|spots|speakers?|talks?|min(?:ute)?s?|days?|weeks?|€|euros?|eur|%|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i;
/** The run of words straight before the number that says it is a time. */
const LEAD =
  /(?:(?:\b(?:at|starts?|starting|begins?|beginning|kick(?:s|ing)?[- ]?off|opens?|doors|from|between|until|till|til|ends?|ending|finish(?:es|ing)?|by|to|around|about|approx|circa|time|is|be|will|now|moved)|[@~:=]|às|das|até)[\s.]*)+$/iu;
const START = /\b(?:start|begin|kick)/i;

const two = (n: number): string => String(n).padStart(2, '0');
interface Part {
  hours: number[];
  min: number;
  /** Nothing but digits: a number, until the note says it is a time. */
  bare: boolean;
}

/** One side of an expression: the hours it can mean (two when "6:30" does not say which half of the day). */
function part(raw: string, inherited?: 'am' | 'pm'): Part | undefined {
  const s = raw.toLowerCase().trim();
  if (s === 'noon' || s === 'midday') return { hours: [12], min: 0, bare: false };
  if (s === 'midnight') return { hours: [0], min: 0, bare: false };
  // "half past six", "quarter to 7", "six o'clock".
  const said = /^(?:(half|quarter)\s(past|to)\s)?([a-z]+|\d{1,2})(?:\s?o['’]?clock)?$/.exec(s);
  if (said && !/^\d+$/.test(s)) {
    const n = HOURS.includes(said[3] ?? '') ? HOURS.indexOf(said[3] ?? '') + 1 : Number(said[3]);
    if (!(n >= 1 && n <= 12)) return undefined;
    const minutes = !said[1] ? 0 : said[1] === 'half' ? 30 : said[2] === 'to' ? 45 : 15;
    if (said[1] === 'half' && said[2] === 'to') return undefined;
    const hour = (n % 12) - (said[2] === 'to' ? 1 : 0);
    return { hours: [hour + 12, (hour + 24) % 24], min: minutes, bare: false };
  }
  const m =
    /^(\d{4})\D*$/.exec(s) !== null
      ? /^(\d{2})(\d{2})\s?(.*)$/.exec(s)
      : /^(\d{1,2})(?:[:.h](\d{2})m?)?\s?(.*)$/.exec(s);
  if (!m) return undefined;
  const h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (h > 23 || min > 59) return undefined;
  const suffix = (m[3] ?? '').replace(/\./g, '');
  const half = suffix === 'am' || suffix === 'pm' ? suffix : inherited;
  const bare = /^\d+$/.test(s);
  if (half) {
    if (h < 1 || h > 12) return suffix === half ? undefined : { hours: [h], min, bare };
    return { hours: [(h % 12) + (half === 'pm' ? 12 : 0)], min, bare };
  }
  const explicit = m[1]?.length === 2 || h === 0 || h >= 12;
  // A meetup is in the evening far more often: that reading is proposed first.
  return { hours: explicit ? [h] : [h + 12, h], min, bare };
}
const halfOf = (raw: string): 'am' | 'pm' | undefined => {
  const m = /([ap])\.?m\.?$/i.exec(raw.trim());
  return m ? (m[1]?.toLowerCase() === 'a' ? 'am' : 'pm') : undefined;
};
const singles = (p: Part | undefined): TimeReading[] =>
  p ? p.hours.map((h) => ({ start: `${two(h)}:${two(p.min)}` })) : [];

/** Each start with the first end after it. */
function ranges(a: string, b: string): TimeReading[] {
  const to = part(b);
  if (!to) return [];
  const half = halfOf(b);
  const pairs = (from: Part | undefined): TimeReading[] =>
    (from?.hours ?? []).flatMap((h) => {
      const start = h * 60 + (from?.min ?? 0);
      const end = to.hours.map((x) => x * 60 + to.min).sort((x, y) => x - y);
      const e = end.find((x) => x > start);
      const text = (n: number): string => `${two(Math.floor(n / 60))}:${two(n % 60)}`;
      return e === undefined ? [] : [{ start: text(start), end: text(e) }];
    });
  const same = half && !halfOf(a) ? pairs(part(a, half)) : [];
  return same.length > 0 ? same : pairs(part(a));
}

interface Found {
  words: string;
  at: number;
  readings: TimeReading[];
  why?: string;
  anchored: boolean;
  /** The words before it speak of an end ("until 20"). */
  saysEnd: boolean;
}

function readAt(text: string, m: RegExpExecArray): Found | undefined {
  const [words, a = '', sep = '', b] = m;
  const before = text.slice(0, m.index);
  const after = text.slice(m.index + words.length);
  if (COUNTS.test(after)) return undefined;
  const lead = LEAD.exec(before)?.[0] ?? '';
  const anchored = lead !== '';
  const saysEnd = /\b(?:until|till?|ends?|ending|finish\w*|by)\b|até/iu.test(lead);
  const found = (readings: TimeReading[], why?: string): Found => ({
    words,
    at: m.index,
    readings,
    anchored,
    saysEnd,
    ...(why ? { why } : {}),
  });
  const notATime = `"${words}" is not a time of day`;
  if (b === undefined) {
    const p = part(a);
    if (!p) return found([], notATime);
    const year = /^20[2-4]\d$/.test(a);
    if (p.bare && (!anchored || (year && !/\bat\s*$/i.test(lead))))
      return found(
        [],
        `"${words}" is a number, and nothing beside it says it is a time (write "at ${words}")`,
      );
    return found(singles(p));
  }
  if (sep.trim().toLowerCase() === 'and' && !/\bbetween\b/i.test(lead)) return undefined;
  const range = ranges(a, b);
  const hyphen = /[-–—]/.test(sep);
  const minutes = /^(\d{2})(\s?[ap]\.?m\.?|\s?h(?:rs?|ours)?)?$/i.exec(b);
  // "18-20" can be 18:20; "18-8", "18h-20" and "18 to 20" cannot.
  const single =
    hyphen && minutes && /^\d{1,2}$/.test(a)
      ? singles(part(`${a}:${minutes[1] ?? ''}${minutes[2] ?? ''}`))
      : [];
  if (single.length === 0) return found(range, range.length > 0 ? undefined : notATime);
  // "18-00", "18-30": no evening runs from 18 to 00 or to 30.
  const hour = Number(minutes?.[1]);
  if (range.length === 0 || hour <= Number(a) || hour > 23) return found(single);
  if (/\b(?:from|between)\b|das/iu.test(lead)) return found(range);
  if (START.test(lead) || saysEnd || /\bat\b|@|às/iu.test(lead))
    return found(/\s/.test(sep) ? [...range, ...single] : single);
  // "Starts on Tuesday, 18-20": a start is spoken of, but not of this number.
  const sentence = before.split(/\n|[.!?]\s/).at(-1) ?? '';
  return found(START.test(sentence) ? [...range, ...single] : range);
}

/** What `span`, words of `text`, says as a time, read where it stands in the text. */
export function readTime(span: string, text: string, role: 'start' | 'end'): ReadTime {
  const s = span.trim();
  const here: [number, number][] = [];
  for (let i = text.indexOf(s); s && i >= 0; i = text.indexOf(s, i + 1))
    here.push([i, i + s.length]);
  const found = [...text.matchAll(EXPRESSION)]
    .filter((m) => here.some(([from, to]) => m.index < to && from < m.index + m[0].length))
    .map((m) => readAt(text, m))
    .filter((f): f is Found => f !== undefined);
  const score = (f: Found): number =>
    (f.readings.length > 0 ? 4 : 0) +
    (f.anchored ? 1 : 0) +
    (f.anchored && f.saysEnd === (role === 'end') ? 2 : 0);
  const best = found.sort((x, y) => score(y) - score(x))[0];
  if (!best) return { ok: false, why: `"${s}" is not a time of day` };
  const { words, at, readings, why } = best;
  const [only] = readings;
  if (!only) return { ok: false, why: why ?? `"${words}" is not a time of day` };
  return readings.length === 1
    ? { ok: true, reading: only, words, at }
    : { ok: false, words, at, readings };
}

export const readingText = (r: TimeReading): string => (r.end ? `${r.start} to ${r.end}` : r.start);
