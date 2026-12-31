import type { Event } from '../../src/domain/event.schema.js';
import type { Organisation } from '../../src/domain/organisation.schema.js';
import type { Speaker } from '../../src/domain/speaker.schema.js';
import type { NoteIntake } from '../../src/events/speaker-intake.js';
import { buildProposal } from '../../src/intake/note/proposal.js';
import { questionsFor } from '../../src/intake/note/questions.js';
import { EMPTY, WRITTEN_ON } from './eval.js';

/**
 * Whole notes, as they are written, and EVERYTHING that must come of each: every field, every question, every remark.
 * One missing fails, and so does one too many. cases.json asks how a value is typed; this asks what a note is read as.
 */
export interface WholeCase {
  /** What made this a case. */
  why: string;
  note: string;
  /** What a perfect model hands over: spans of the note. */
  given: Partial<NoteIntake>;
  /** "key = value", in any order. */
  reads: string[];
  /** "key: option | option". */
  asks?: string[];
  /** A part of each remark. */
  says?: string[];
  /** The model is taken to have missed something: what is said about it is checked, and no model is asked. */
  missed?: true;
  /** `talk`: Ana Two is confirmed and gives talk 1, with a title and an affiliation. Else the event is bare. */
  stored?: 'talk';
}

const T = '2026-12-01T00:00:00.000Z';
const base = { version: 1, createdAt: T, updatedAt: T };
const FEB = 'eeeeeeeeeeeeeeeeeeeeeee1';
const ANA = 'aaaaaaaaaaaaaaaaaaaaaaa1';
const ORGS: Organisation[] = [
  {
    ...base,
    _id: 'bbbbbbbbbbbbbbbbbbbbbbb1',
    name: 'Java User Group Lisbon',
    aliases: ['Lisbon JUG'],
    kind: 'user_group',
    contacts: [],
    history: [],
  },
  {
    ...base,
    _id: 'bbbbbbbbbbbbbbbbbbbbbbb2',
    name: 'NORVELA',
    kind: 'venue',
    contacts: [],
    history: [],
  },
];
const EVENT: Event = {
  ...base,
  _id: FEB,
  title: 'The February meetup',
  phase: 'planning',
  coHostOrganisationIds: [],
  agenda: [],
};
const WITH_TALK: Event = {
  ...EVENT,
  speakers: [
    {
      speakerId: ANA,
      title: 'Vector Search In Production',
      affiliation: 'Staff Engineer at Cogwheel',
    },
  ],
  runOfShow: [{ kind: 'speaker', speakerId: ANA }],
};
const SPEAKER: Speaker = {
  ...base,
  _id: ANA,
  name: 'Ana Two',
  emails: [],
  handles: {},
  topics: [],
  links: {},
  perEvent: [{ eventId: FEB, status: 'confirmed', updatedAt: T }],
};

export interface WholeResult {
  c: WholeCase;
  /** What is wrong, one line each. None: it passed. */
  wrong: string[];
}

export function checkWhole(c: WholeCase, intake: NoteIntake): WholeResult {
  const p = buildProposal(c.note, intake, {
    event: c.stored ? WITH_TALK : EVENT,
    venue: null,
    organisations: ORGS,
    speakers: c.stored ? [SPEAKER] : [],
    timeZone: 'Europe/Lisbon',
    writtenOn: WRITTEN_ON,
  });
  const reads = p.fields.map(
    (f) =>
      `${f.key}${f.talk ? ` ${String(f.talk)}` : ''} = ${f.value}${f.replaces ? ` (replaces ${f.replaces})` : ''}`,
  );
  const asks = [...questionsFor(p.fields), ...(p.questions ?? [])].map(
    (q) => `${p.fields[q.field]?.key ?? ''}: ${q.options.map((o) => o.label).join(' | ')}`,
  );
  // Said with every note that gives a talk to someone unconfirmed: a reminder, not a reading.
  const says = p.notes.filter((n) => !n.startsWith('Giving talk '));
  const compare = (what: string, want: readonly string[], got: readonly string[]): string[] => [
    ...want.filter((w) => !got.includes(w)).map((w) => `${what} missing: ${w}`),
    ...got.filter((g) => !want.includes(g)).map((g) => `${what} not expected: ${g}`),
  ];
  const wanted = c.says ?? [];
  return {
    c,
    wrong: [
      ...compare('field', c.reads, reads),
      ...compare('question', c.asks ?? [], asks),
      ...wanted.filter((w) => !says.some((s) => s.includes(w))).map((w) => `remark missing: ${w}`),
      ...says
        .filter((s) => !wanted.some((w) => s.includes(w)))
        .map((s) => `remark not expected: ${s}`),
    ],
  };
}

export const givenOf = (c: WholeCase): NoteIntake => ({ ...EMPTY, ...c.given });

export function renderWhole(title: string, results: readonly WholeResult[]): string[] {
  const misses = results.filter((r) => r.wrong.length > 0);
  return [
    `## ${title}: ${String(results.length - misses.length)}/${String(results.length)}`,
    '',
    ...misses.flatMap((r) => [
      `- "${r.c.note.replace(/\n/g, ' ')}"`,
      ...r.wrong.map((w) => `  - ${w}`),
    ]),
    ...(misses.length > 0 ? [''] : []),
  ];
}
