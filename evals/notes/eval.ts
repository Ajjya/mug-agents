import { centsToText, typedToCents } from '../../src/events/expense-rules.js';
import type { NoteIntake } from '../../src/events/speaker-intake.js';
import { buildProposal } from '../../src/intake/note/proposal.js';
import { questionsFor } from '../../src/intake/note/questions.js';

/**
 * How the organiser types ONE value, as cases (a whole note is whole.ts): each is read, asked about or refused, and which one is expected. A case goes
 * through the same code as a note from the bot, up to the questions it would show. The notes are written on one fixed
 * day, so nothing here goes stale.
 */

export const WRITTEN_ON = '2026-12-30'; // a Wednesday

export interface NoteCase {
  field: 'event_date' | 'start_time' | 'end_time' | 'capacity' | 'talk_duration' | 'money';
  typed: string;
  /** The whole note. Money is typed in a command, and has none. */
  note?: string;
  reads?: string;
  asks?: string[];
  refused?: true;
}

export const expected = (c: NoteCase): string =>
  c.reads !== undefined ? `reads ${c.reads}` : c.asks ? `asks ${c.asks.join(' | ')}` : 'refused';

const KEY = {
  event_date: 'date',
  start_time: 'startTime',
  end_time: 'endTime',
  capacity: 'capacity',
  talk_duration: 'talkDuration',
} as const;

export const EMPTY: NoteIntake = {
  event_date: null,
  start_time: null,
  end_time: null,
  city: null,
  venue_name: null,
  venue_address: null,
  venue_contact_name: null,
  online: null,
  capacity: null,
  co_host: null,
  food: null,
  speaker_name: null,
  speaker_confirmed: null,
  talk_duration: null,
  talk_language: null,
  talk_title: null,
  speaker_affiliation: null,
};

/** What a perfect model hands over: the words themselves. Leaves only the code to measure. */
export const wordsOf = (c: NoteCase): NoteIntake => ({
  ...EMPTY,
  ...(c.field === 'money' ? {} : { [c.field]: c.typed }),
  ...(c.field === 'talk_duration' ? { speaker_name: 'Ana Two' } : {}),
});

/** What comes of it: "reads 18:00", "asks 50 | 40" (a question the bot would show), or "refused". */
export function outcome(c: NoteCase, intake: NoteIntake): string {
  if (c.field === 'money') {
    const cents = typedToCents(c.typed);
    return cents === undefined ? 'refused' : `reads ${centsToText(cents)}`;
  }
  const { fields } = buildProposal(c.note ?? '', intake, {
    venue: null,
    organisations: [],
    speakers: [],
    timeZone: 'Europe/Lisbon',
    writtenOn: WRITTEN_ON,
  });
  const i = fields.findIndex((f) => f.key === KEY[c.field as keyof typeof KEY]);
  const f = fields[i];
  if (!f) return 'refused';
  const q = questionsFor(fields).find((x) => x.field === i);
  if (q?.kind === 'unlikely') return `asks ${f.value}?`;
  const range = (start: string, end?: string): string => (end ? `${start} to ${end}` : start);
  if (q)
    return `asks ${(f.alternatives ?? []).map((a) => range(a.value, a.end?.value)).join(' | ')}`;
  const end = c.field === 'start_time' ? fields.find((x) => x.key === 'endTime')?.value : undefined;
  return `reads ${range(f.value, end)}`;
}

export interface NoteResult {
  c: NoteCase;
  got: string;
}
export const passed = (r: NoteResult): boolean => r.got === expected(r.c);

/** The numbers: per field and in all, then every miss. */
export function renderNotes(title: string, results: readonly NoteResult[]): string[] {
  const count = (rs: readonly NoteResult[]): string =>
    `${String(rs.filter(passed).length)}/${String(rs.length)}`;
  const kinds = ['reads', 'asks', 'refused'] as const;
  const row = (name: string, rs: readonly NoteResult[]): string =>
    `| ${name} | ${kinds.map((k) => count(rs.filter((r) => expected(r.c).startsWith(k)))).join(' | ')} | ${count(rs)} |`;
  const misses = results.filter((r) => !passed(r));
  return [
    `## ${title}: ${count(results)}`,
    '',
    '| field | reads | asks | refused | all |',
    '| --- | --- | --- | --- | --- |',
    ...[...new Set(results.map((r) => r.c.field))].map((f) =>
      row(
        f,
        results.filter((r) => r.c.field === f),
      ),
    ),
    row('**all**', results),
    '',
    ...(misses.length > 0
      ? [
          'Misses:',
          '',
          ...misses.map(
            (r) =>
              `- ${r.c.field}, "${r.c.note ?? r.c.typed}": expected ${expected(r.c)}; got ${r.got}`,
          ),
          '',
        ]
      : []),
  ];
}
