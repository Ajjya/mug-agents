import type { RunOfShowItem } from '../domain/event.schema.js';

/**
 * Which talk is number n: the n-th `speaker` segment of the run of show. The one place that counts them, for the deck,
 * the record's views and a note's "talk 2, speakers ...".
 *
 * A segment whose speakers have ALL declined is skipped and has no number. One with no speaker yet has a number: it is a
 * talk still to be given to someone.
 */

const lc = (s: string): string => s.toLowerCase();

/** Everyone a segment names, in order: its speaker, then the co-speakers. */
export function segmentSpeakers(r: RunOfShowItem): string[] {
  return r.kind !== 'speaker'
    ? []
    : [...(r.speakerId ? [r.speakerId] : []), ...(r.coSpeakerIds ?? [])];
}

export type Declined = (speakerId: string) => boolean;

/** M8: a talk nobody is left to give. */
export function isSkipped(r: RunOfShowItem, declined: Declined): boolean {
  const ids = segmentSpeakers(r);
  return ids.length > 0 && ids.every(declined);
}

export interface NumberedTalk {
  number: number;
  /** Its place in the run of show. */
  index: number;
  /** Who gives it: those who have not declined. */
  speakerIds: string[];
}

export function numberedTalks(ros: readonly RunOfShowItem[], declined: Declined): NumberedTalk[] {
  const out: NumberedTalk[] = [];
  ros.forEach((r, index) => {
    if (r.kind !== 'speaker' || isSkipped(r, declined)) return;
    out.push({
      number: out.length + 1,
      index,
      speakerIds: segmentSpeakers(r).filter((id) => !declined(id)),
    });
  });
  return out;
}

export function withSpeakers(r: RunOfShowItem, ids: readonly string[]): RunOfShowItem {
  const { speakerId: _s, coSpeakerIds: _c, ...rest } = r;
  const [first, ...others] = ids;
  return {
    ...rest,
    ...(first ? { speakerId: first } : {}),
    ...(others.length > 0 ? { coSpeakerIds: others } : {}),
  };
}

/**
 * The run of show with talk `number` given to `ids`, in that order. They leave any other talk, which keeps its number.
 * A talk not there yet is made, and so are the ones before it, with no speaker: talk 2 stays talk 2.
 */
export function assignTalk(
  ros: readonly RunOfShowItem[],
  declined: Declined,
  number: number,
  ids: readonly string[],
): RunOfShowItem[] {
  const next = [...ros];
  const talks = numberedTalks(next, declined);
  for (let n = talks.length; n < number; n++) {
    const last = next.findLastIndex((r) => r.kind === 'speaker');
    const end = next.findIndex((r) => ['quiz_announce', 'quiz', 'closing'].includes(r.kind));
    next.splice(last >= 0 ? last + 1 : end >= 0 ? end : next.length, 0, { kind: 'speaker' });
  }
  const at = numberedTalks(next, declined)[number - 1]?.index;
  const given = new Set(ids.map(lc));
  return next.map((r, i) => {
    if (r.kind !== 'speaker') return r;
    const now = segmentSpeakers(r);
    // One who declined stays named in the segment, as in every other one.
    if (i === at)
      return withSpeakers(r, [...ids, ...now.filter((x) => declined(x) && !given.has(lc(x)))]);
    return now.some((x) => given.has(lc(x)))
      ? withSpeakers(
          r,
          now.filter((x) => !given.has(lc(x))),
        )
      : r;
  });
}
