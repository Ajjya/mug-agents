import { describe, expect, it } from 'vitest';
import type { Event } from '../../src/domain/event.schema.js';
import type { Organisation } from '../../src/domain/organisation.schema.js';
import type { Speaker } from '../../src/domain/speaker.schema.js';
import type { ProposedField } from '../../src/domain/telegram.schema.js';
import { EventAdmin } from '../../src/events/event-admin.js';
import { readiness } from '../../src/events/readiness.js';
import { renderBrief, renderShow, type RecordContext } from '../../src/events/record-view.js';
import { noteIntakeSchema, type NoteIntake } from '../../src/events/speaker-intake.js';
import { applyNote, type NoteToApply } from '../../src/intake/note/apply.js';
import { retractionCue } from '../../src/intake/note/guards.js';
import { buildProposal } from '../../src/intake/note/proposal.js';
import { answer, nextQuestion, questionsFor } from '../../src/intake/note/questions.js';
import { renderFields } from '../../src/intake/proposal.service.js';
import { UndeclaredWriteError } from '../../src/record/provenance.js';
import type { LedgerEntity, LedgerStore } from '../../src/record/ledger.js';
import { RecordQueries } from '../../src/web/record-queries.js';
import {
  FIXTURE_WRITES,
  InMemoryEventsRepository,
  InMemoryOrganisationsRepository,
  InMemoryProposalsRepository,
  InMemorySpeakersRepository,
} from '../support/in-memory.repositories.js';
import { buildIntake, NULLS, seed } from '../support/intake-harness.js';

/**
 * M8: a note can say something is no longer so. The model reports WHAT (`no_longer`); code decides whether the words
 * say it, matches it against THIS event only, shows everything that goes with it, and writes nothing until Write.
 */

const FEB = 'eeeeeeeeeeeeeeeeeeeeeee1';
const JUG = 'bbbbbbbbbbbbbbbbbbbbbbb2';
const PY = 'bbbbbbbbbbbbbbbbbbbbbbb3';
const NORVELA = 'bbbbbbbbbbbbbbbbbbbbbbb4';
const JEFF = 'ddddddddddddddddddddddd1';
const JEFF2 = 'ddddddddddddddddddddddd2';
const NUNO = 'ddddddddddddddddddddddd3';
const CONTACT = 'aaaaaaaaaaaaaaaaaaaaaaa1';
const T = '2026-12-01T00:00:00.000Z';
const TZ = 'Europe/Lisbon';

const org = (id: string, name: string, aliases?: string[]): Organisation => ({
  _id: id,
  name,
  kind: id === NORVELA ? 'venue' : 'user_group',
  contacts: [],
  history: [],
  ...(aliases ? { aliases } : {}),
  version: 1,
  createdAt: T,
  updatedAt: T,
});
const ORGS = [
  org(JUG, 'Java User Group Lisbon', ['Lisbon JUG']),
  org(PY, 'Lisbon Python User Group', ['python UG']),
  org(NORVELA, 'NORVELA'),
];
const speaker = (
  id: string,
  name: string,
  status?: Speaker['perEvent'][number]['status'],
): Speaker => ({
  _id: id,
  name,
  emails: [],
  handles: {},
  topics: [],
  links: {},
  perEvent: status ? [{ eventId: FEB, status, updatedAt: T }] : [],
  version: 1,
  createdAt: T,
  updatedAt: T,
});
const event = (over: Partial<Event> = {}): Event => ({
  _id: FEB,
  title: 'Vector search in production',
  phase: 'planning',
  date: '2027-02-23T18:30:00.000Z',
  coHostOrganisationIds: [],
  agenda: [],
  version: 5,
  createdAt: T,
  updatedAt: T,
  ...over,
});
const propose = (
  note: string,
  x: Partial<NoteIntake>,
  e: Event,
  speakers: Speaker[] = [],
  waitingDrafts?: Map<string, string[]>,
) =>
  buildProposal(
    note,
    { ...NULLS, ...x },
    {
      event: e,
      venue: e.venueOrganisationId
        ? (ORGS.find((o) => o._id === e.venueOrganisationId) ?? null)
        : null,
      organisations: ORGS,
      speakers,
      timeZone: TZ,
      writtenOn: '2026-12-16',
      ...(waitingDrafts ? { waitingDrafts } : {}),
    },
  );
const keys = (fs: readonly ProposedField[]) => fs.map((f) => f.key);

describe('the model reports retractions separately; code checks the words', () => {
  it('no_longer is part of the intake schema: verbatim name and words, nothing else', () => {
    const note = 'Lisbon JUG is not co-hosting February any more';
    const ok = noteIntakeSchema(note).safeParse({
      ...NULLS,
      no_longer: [
        { field: 'co_host', name: 'Lisbon JUG', words: 'is not co-hosting February any more' },
      ],
    });
    expect(ok.success).toBe(true);
    const invented = noteIntakeSchema(note).safeParse({
      ...NULLS,
      no_longer: [{ field: 'co_host', name: 'Lisbon JUG', words: 'stopped co-hosting' }],
    });
    expect(invented.success).toBe(false);
    // A single value is never something a note retracts.
    expect(
      noteIntakeSchema('capacity is no longer 50').safeParse({
        ...NULLS,
        no_longer: [{ field: 'capacity', name: '50', words: 'no longer' }],
      }).success,
    ).toBe(false);
  });

  it('the cue list is closed', () => {
    for (const w of [
      'is not co-hosting',
      'is no longer NORVELA',
      'dropped out',
      'pulled out',
      'withdrew',
      'cancelled',
      'fell through',
      'is off',
      "won't make it",
      "can't make it",
      "isn't",
      "aren't co-hosting",
      'out of the meetup',
      'any more',
      'anymore',
    ])
      expect(retractionCue(w), w).toBeDefined();
    expect(retractionCue('is co-hosting with us')).toBeUndefined();
    expect(retractionCue('only python UG')).toBeUndefined();
  });

  it('words without a cue are not taken, and the bot says so', () => {
    const e = event({ coHostOrganisationIds: [JUG] });
    const p = propose(
      'Lisbon JUG is busy with their own thing',
      {
        no_longer: [
          { field: 'co_host', name: 'Lisbon JUG', words: 'is busy with their own thing' },
        ],
      },
      e,
    );
    expect(p.fields).toEqual([]);
    expect(p.notes).toContain(
      '"is busy with their own thing" does not say it is no longer so: not taken.',
    );
  });

  it('a negated span with no no_longer entry is asked with three buttons, never proposed', () => {
    const p = propose(
      'Lisbon JUG is not co-hosting February any more',
      { co_host: 'Lisbon JUG' },
      event(),
    );
    expect(p.fields[0]).toMatchObject({ key: 'coHost', heldFor: 'not' });
    const qs = questionsFor(p.fields);
    expect(qs[0]?.kind).toBe('polarity');
    expect(qs[0]?.options.map((o) => o.label)).toEqual(['Added', 'No longer', 'Neither']);
  });
});

describe('the three example notes and the 17:03 note: a retraction or a question, never an addition', () => {
  it('"Lisbon JUG is not co-hosting February any more": the co-host goes, and its notes line is offered', () => {
    const note = 'Lisbon JUG is not co-hosting February any more';
    const e = event({
      coHostOrganisationIds: [JUG, PY],
      notes: 'NORVELA offered the room\nCo-host: Lisbon JUG',
    });
    // The model put the name in co_host too: the retraction wins, nothing is added or asked.
    const p = propose(
      note,
      {
        co_host: 'Lisbon JUG',
        no_longer: [
          { field: 'co_host', name: 'Lisbon JUG', words: 'is not co-hosting February any more' },
        ],
      },
      e,
    );
    expect(keys(p.fields)).toEqual(['coHostRemoved', 'notesLineRemoved']);
    expect(p.fields.some((f) => f.heldFor)).toBe(false);
    expect(questionsFor(p.fields)).toEqual([]);
    expect(p.fields[0]).toMatchObject({
      value: 'Java User Group Lisbon',
      refId: JUG,
      confirmed: false,
    });
    expect(p.fields[1]).toMatchObject({ value: 'Co-host: Lisbon JUG' });
    expect(p.fields[1]?.consequences).toBeUndefined();

    const ticked = p.fields.map((f) => ({ ...f, confirmed: true }));
    expect(renderFields({ fields: ticked, notes: p.notes })).toBe(
      [
        '1. ✓ ✕ co-host: Java User Group Lisbon, no longer',
        '   from your words: "is not co-hosting February any more"',
        '   The organisation stays in the directory.',
        '2. ✓ remove from the event\'s notes: "Co-host: Lisbon JUG" (no longer so)',
        '   from your words: "is not co-hosting February any more"',
        'After this: co-hosts are Lisbon Python User Group.',
        '',
        'Tap a number to confirm it, then Write. Nothing is written until then.',
      ].join('\n'),
    );
  });

  it('JUG never linked, only in the notes: the retraction is that line alone', () => {
    const p = propose(
      'Lisbon JUG is not co-hosting February any more',
      {
        no_longer: [
          { field: 'co_host', name: 'Lisbon JUG', words: 'is not co-hosting February any more' },
        ],
      },
      event({ coHostOrganisationIds: [PY], notes: 'Co-host: Lisbon JUG' }),
    );
    expect(keys(p.fields)).toEqual(['notesLineRemoved']);
  });

  it('"the venue ... is no longer NORVELA": the link, its contact and arrival go; TBC; capacity is its own item', () => {
    const e = event({
      venueOrganisationId: NORVELA,
      venue: { mode: 'physical', contactId: CONTACT, arrivalTime: '18:00' },
      capacity: {
        value: 50,
        source: {
          kind: 'mail',
          messageId: 'm1',
          quote: 'The room has seats for 50 people',
        },
      },
      notes: 'NORVELA offered the room',
    });
    const p = propose(
      'the venue for the February meetup is no longer NORVELA',
      { no_longer: [{ field: 'venue_name', name: 'NORVELA', words: 'is no longer NORVELA' }] },
      e,
    );
    expect(keys(p.fields)).toEqual(['venueRemoved', 'capacityRemoved', 'notesLineRemoved']);
    expect(p.fields[0]?.consequences).toEqual([
      "goes with it: the venue's contact person (that venue's person)",
      "goes with it: the arrival time 18:00 (that venue's setup time)",
      'The venue becomes TBC.',
      'The organisation stays in the directory.',
      'After this: Activation form, Listing and Announcement post are blocked on a venue.',
    ]);
    // Never removed silently, never kept silently: offered, saying where it came from.
    expect(p.fields[1]).toMatchObject({ key: 'capacityRemoved', value: '50', confirmed: false });
    expect(p.fields[1]?.consequences?.[0]).toContain('The room has seats for 50 people');
  });

  it('an output already produced gets a warning; the bot does not edit what is published', () => {
    const e = event({
      venueOrganisationId: NORVELA,
      venue: { mode: 'physical' },
      produced: [{ output: 'listing', on: '2026-12-02T10:00:00.000Z' }],
    });
    const p = propose(
      'no longer NORVELA',
      { no_longer: [{ field: 'venue_name', name: 'NORVELA', words: 'no longer NORVELA' }] },
      e,
    );
    expect(p.fields[0]?.consequences).toContain(
      '! The listing was marked produced on 2 December: it may still name them. Update it yourself.',
    );
    expect(p.fields[0]?.consequences).toContain(
      'After this: Activation form and Announcement post are blocked on a venue.',
    );
  });

  it('"Basil dropped out of the February meetup": declined, never a new speaker', () => {
    const e = event({
      speakers: [{ speakerId: JEFF, title: 'Vectors' }],
      runOfShow: [{ kind: 'speaker', speakerId: JEFF, runBy: { organiser: true } }],
    });
    const p = propose(
      'Basil dropped out of the February meetup',
      {
        speaker_name: 'Basil',
        no_longer: [
          { field: 'speaker_name', name: 'Basil', words: 'dropped out of the February meetup' },
        ],
      },
      e,
      [speaker(JEFF, 'Basil Holloway', 'confirmed')],
      new Map([[JEFF, ['ffffffffffffffffffffff01']]]),
    );
    expect(keys(p.fields)).toEqual(['speakerDeclined']);
    expect(p.fields[0]).toMatchObject({
      refId: JEFF,
      replaces: 'confirmed',
      value: 'Basil Holloway',
    });
    expect(p.fields[0]?.consequences).toEqual([
      'Their talk stays on the record, with their documents, photo and deck.',
      'They leave the brief, the listing, the speaker posts, the run of show, the MC script and the deck; readiness no longer asks for their post, abstract or photo.',
      'Their segment in the run of show stays, marked declined, and is skipped.',
      'After this: no confirmed speaker; the Activation form, Listing, Announcement post, Speaker posts and Event deck are blocked on one.',
      'A draft to Basil Holloway waits for approval: reject it with npm run approvals -- reject ffffffffffffffffffffff01 --reason "…"',
    ]);
  });

  it('the 17:03 note: JUG is a retraction, "only python UG" is asked; nothing is added silently', () => {
    const note = 'Lisbon JUG is NOT co-hosting the February meetup, only python UG';
    const p = propose(
      note,
      {
        co_host: 'python UG',
        no_longer: [
          { field: 'co_host', name: 'Lisbon JUG', words: 'is NOT co-hosting the February meetup' },
        ],
      },
      event({ coHostOrganisationIds: [JUG], notes: 'Co-host: Lisbon JUG' }),
    );
    expect(keys(p.fields)).toEqual(['coHost', 'coHostRemoved', 'notesLineRemoved']);
    expect(p.fields[0]).toMatchObject({
      key: 'coHost',
      value: 'Lisbon Python User Group',
      heldFor: 'only',
    });
    expect(p.fields[1]).toMatchObject({ refId: JUG });
    expect(questionsFor(p.fields)[0]?.kind).toBe('polarity');
  });
});

describe('a retraction names something on THIS event, or nothing happens', () => {
  it('never creates an organisation or a speaker; nothing on the record: said, nothing proposed', () => {
    const p = propose(
      'Marrowby is no longer co-hosting, and Basil dropped out',
      {
        no_longer: [
          { field: 'co_host', name: 'Marrowby', words: 'is no longer co-hosting' },
          { field: 'speaker_name', name: 'Basil', words: 'dropped out' },
        ],
      },
      event(),
      [speaker(JEFF, 'Basil Holloway')],
    );
    expect(p.fields).toEqual([]);
    expect(p.notes).toEqual([
      'Nothing on the record says Marrowby is co-hosting Vector search in production: nothing to remove.',
      'Nothing on the record says Basil is speaking at Vector search in production: nothing to remove.',
    ]);
  });

  it('a first name two speakers share is asked; only the one chosen stays', () => {
    const e = event({ speakers: [{ speakerId: JEFF }, { speakerId: JEFF2 }] });
    const p = propose(
      'Basil dropped out',
      { no_longer: [{ field: 'speaker_name', name: 'Basil', words: 'dropped out' }] },
      e,
      [speaker(JEFF, 'Basil Holloway', 'invited'), speaker(JEFF2, 'Basil Marsh', 'confirmed')],
    );
    expect(keys(p.fields)).toEqual(['speakerDeclined', 'speakerDeclined']);
    const qs = [...questionsFor(p.fields), ...(p.questions ?? [])];
    expect(qs.map((q) => q.kind)).toEqual(['which']);
    expect(qs[0]?.options.map((o) => o.label)).toEqual([
      'Basil Holloway',
      'Basil Marsh',
      'Neither',
    ]);
    const r = answer(p.fields, qs, 0, JEFF2);
    expect(r.fields.filter((f) => !f.dropped).map((f) => [f.refId, f.confirmed])).toEqual([
      [JEFF2, true],
    ]);
    expect(nextQuestion(r.fields, r.questions)).toBeUndefined();
  });

  it('declined through the table: refused from slides_received, and said', () => {
    const p = propose(
      'Basil dropped out',
      { no_longer: [{ field: 'speaker_name', name: 'Basil', words: 'dropped out' }] },
      event({ speakers: [{ speakerId: JEFF }] }),
      [speaker(JEFF, 'Basil Holloway', 'slides_received')],
    );
    expect(p.fields).toEqual([]);
    expect(p.notes).toEqual([
      'Basil Holloway is at "slides_received" for this event, and the pipeline has no way to declined from there: nothing written.',
    ]);
  });

  it('un-confirming is not guessed', () => {
    const p = propose(
      "Basil hasn't confirmed after all",
      {
        no_longer: [{ field: 'speaker_name', name: 'Basil', words: "hasn't confirmed after all" }],
      },
      event({ speakers: [{ speakerId: JEFF }] }),
      [speaker(JEFF, 'Basil Holloway', 'confirmed')],
    );
    expect(p.fields).toEqual([]);
    expect(p.notes[0]).toContain('a confirmation is not taken back by a note');
  });
});

describe('notes lines that say the same thing: whole line or nothing', () => {
  it('a line naming it is offered verbatim; a line that also says something else is flagged', () => {
    const e = event({
      coHostOrganisationIds: [JUG],
      notes:
        'NORVELA offered the room; JUG co-hosting\nCo-host: Lisbon JUG\nthe Java folks are co-hosting',
    });
    const p = propose(
      'JUG is not co-hosting any more',
      { no_longer: [{ field: 'co_host', name: 'JUG', words: 'is not co-hosting any more' }] },
      e,
    );
    // "JUG" is neither the name nor an alias of the co-host: only the lines that name it, whole. "The Java folks"
    // does not name it, and lines are not interpreted.
    expect(keys(p.fields)).toEqual(['notesLineRemoved', 'notesLineRemoved']);
    expect(p.fields[0]).toMatchObject({
      value: 'NORVELA offered the room; JUG co-hosting',
      consequences: ['this line also says other things'],
    });
    expect(p.fields[1]?.value).toBe('Co-host: Lisbon JUG');
    expect(p.fields[1]?.consequences).toBeUndefined();
  });
});

describe('replaces names what disappears, each as its own line', () => {
  it('Replaces adds one line per co-host that goes; Joins adds none', () => {
    const p = propose(
      'python UG is co-hosting February',
      { co_host: 'python UG' },
      event({ coHostOrganisationIds: [JUG] }),
    );
    const qs = questionsFor(p.fields);
    expect(qs.map((q) => q.kind)).toEqual(['list_mode']);
    expect(answer(p.fields, qs, 0, 'join').fields).toHaveLength(1);
    const r = answer(p.fields, qs, 0, 'replace');
    expect(keys(r.fields)).toEqual(['coHost', 'coHostRemoved']);
    expect(r.fields[1]).toMatchObject({
      refId: JUG,
      confirmed: true,
      display: '✕ co-host: Java User Group Lisbon, removed (replaced by Lisbon Python User Group)',
    });
    expect(renderFields({ fields: r.fields, notes: [] })).toContain(
      'After this: co-hosts are Lisbon Python User Group.',
    );
  });
});

// ---- writing ----------------------------------------------------------------------------------------

const NOTE_ID = 'cccccccccccccccccccccccc';

async function world(over: Partial<Event> = {}, speakers: Speaker[] = []) {
  const events = new InMemoryEventsRepository(FIXTURE_WRITES);
  const organisations = new InMemoryOrganisationsRepository(FIXTURE_WRITES);
  // Built without a fixture: every speaker write the note makes must declare itself.
  const speakerRepo = new InMemorySpeakersRepository();
  const admin = new EventAdmin(events, 'Europe/Lisbon');
  const ids = new Map<string, string>();
  for (const o of ORGS) {
    const created = await organisations.insert({
      name: o.name,
      kind: o.kind,
      contacts: [],
      history: [],
      ...(o.aliases ? { aliases: o.aliases } : {}),
    });
    ids.set(o._id, created._id);
  }
  const e0 = await admin.create({
    title: 'Vector search in production',
    phase: 'planning',
    date: '2027-02-23T18:30:00.000Z',
    coHostOrganisationIds: [],
    agenda: [],
  });
  const remap = (id: string) => ids.get(id) ?? id;
  const sp: Speaker[] = [];
  for (const s of speakers)
    sp.push(
      await seed(() =>
        speakerRepo.insert({
          name: s.name,
          emails: [],
          handles: {},
          topics: [],
          links: {},
          perEvent: s.perEvent.map((p) => ({ ...p, eventId: e0._id })),
        }),
      ),
    );
  const sid = new Map(speakers.map((s, i) => [s._id, sp[i]?._id ?? '']));
  const e = await admin.patch(e0._id, {
    ...over,
    coHostOrganisationIds: (over.coHostOrganisationIds ?? []).map(remap),
    ...(over.venueOrganisationId ? { venueOrganisationId: remap(over.venueOrganisationId) } : {}),
    ...(over.speakers
      ? {
          speakers: over.speakers.map((t) => ({
            ...t,
            speakerId: sid.get(t.speakerId) ?? t.speakerId,
          })),
        }
      : {}),
    ...(over.runOfShow
      ? {
          runOfShow: over.runOfShow.map((r) => ({
            ...r,
            ...(r.speakerId ? { speakerId: sid.get(r.speakerId) ?? r.speakerId } : {}),
          })),
        }
      : {}),
  });
  const deps = {
    admin,
    organisations,
    speakers: speakerRepo,
    timeZone: TZ,
    now: () => new Date('2026-12-16T10:00:00Z'),
  };
  return { events, organisations, speakers: speakerRepo, admin, e, deps, remap, sid };
}
const toApply = (e: Event, fields: ProposedField[], text = 'note'): NoteToApply => ({
  _id: NOTE_ID,
  eventId: e._id,
  baseVersion: e.version,
  surface: 'telegram',
  payload: { kind: 'note', text, receivedAt: T, candidates: [], fields, notes: [] },
});

describe('Write: nothing deleted, every removed leaf in the ledger with its before and no after', () => {
  it('co-host removal: the id goes, the organisation stays, the ledger holds the list before and after', async () => {
    const w = await world({
      coHostOrganisationIds: [JUG, PY],
      notes: 'Co-host: Lisbon JUG\nNORVELA offered the room',
    });
    const words = 'is not co-hosting February any more';
    const r = await applyNote(
      toApply(w.e, [
        {
          key: 'coHostRemoved',
          span: words,
          retracts: 'Lisbon JUG',
          value: 'Java User Group Lisbon',
          refId: w.remap(JUG),
          display: '✕ co-host',
          confirmed: true,
        },
        {
          key: 'notesLineRemoved',
          span: words,
          retracts: 'Lisbon JUG',
          value: 'Co-host: Lisbon JUG',
          display: 'line',
          confirmed: true,
        },
      ]),
      w.deps,
    );
    expect(r.event.coHostOrganisationIds).toEqual([w.remap(PY)]);
    expect(r.event.notes).toBe('NORVELA offered the room');
    expect(await w.organisations.findById(w.remap(JUG))).not.toBeNull();
    const last = w.events.ledger.entries.at(-1);
    const hosts = last?.changes.filter((x) => x.path.startsWith('coHostOrganisationIds')) ?? [];
    // Only the one that went: the other's source is not touched.
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).not.toHaveProperty('after');
    expect(hosts[0]).toMatchObject({
      path: `coHostOrganisationIds.${w.remap(JUG)}`,
      before: w.remap(JUG),
      source: { kind: 'note', proposalId: NOTE_ID, quote: words },
    });
    expect(last?.changes.find((x) => x.path === 'notes')?.before).toBe(
      'Co-host: Lisbon JUG\nNORVELA offered the room',
    );
  });

  it('venue removal: the link, contact and arrival go, physical becomes TBC; capacity only when ticked', async () => {
    const w = await world({
      venueOrganisationId: NORVELA,
      venue: { mode: 'physical', contactId: CONTACT, arrivalTime: '18:00' },
      capacity: { value: 50 },
    });
    const words = 'is no longer NORVELA';
    const venueGone: ProposedField = {
      key: 'venueRemoved',
      span: words,
      retracts: 'NORVELA',
      value: 'NORVELA',
      refId: w.remap(NORVELA),
      display: '✕ venue',
      confirmed: true,
    };
    const capacityGone: ProposedField = {
      key: 'capacityRemoved',
      span: words,
      retracts: 'NORVELA',
      value: '50',
      display: '✕ capacity',
      confirmed: false,
    };
    const r = await applyNote(toApply(w.e, [venueGone, capacityGone]), w.deps);
    expect(r.event.venueOrganisationId).toBeUndefined();
    expect(r.event.venue).toEqual({ mode: 'tbc' });
    expect(r.event.capacity?.value).toBe(50);
    const changes = w.events.ledger.entries.at(-1)?.changes ?? [];
    expect(changes.find((c) => c.path === 'venueOrganisationId')).toMatchObject({
      before: w.remap(NORVELA),
      source: { kind: 'note', quote: words },
    });
    expect(changes.find((c) => c.path === 'venueOrganisationId')).not.toHaveProperty('after');
    expect(changes.find((c) => c.path === 'venue.contactId')).toMatchObject({ before: CONTACT });
    expect(await w.organisations.findById(w.remap(NORVELA))).not.toBeNull();

    const again = await applyNote(toApply(r.event, [{ ...capacityGone, confirmed: true }]), w.deps);
    expect(again.event.capacity).toBeUndefined();
  });

  it('a virtual event stays virtual when a venue link goes', async () => {
    const w = await world({ venueOrganisationId: NORVELA, venue: { mode: 'virtual' } });
    const r = await applyNote(
      toApply(w.e, [
        {
          key: 'venueRemoved',
          span: 'no longer NORVELA',
          value: 'NORVELA',
          refId: w.remap(NORVELA),
          display: 'x',
          confirmed: true,
        },
      ]),
      w.deps,
    );
    expect(r.event.venue).toEqual({ mode: 'virtual' });
  });

  it('speaker: declined through the table with the words as its reason; talk and segment stay; in the ledger', async () => {
    const w = await world(
      {
        speakers: [
          { speakerId: JEFF, title: 'Vectors at scale' },
          { speakerId: NUNO, title: 'Atlas' },
        ],
        runOfShow: [{ kind: 'speaker', speakerId: JEFF, runBy: { organiser: true } }],
      },
      [speaker(JEFF, 'Basil Holloway', 'confirmed'), speaker(NUNO, 'Nuno Reis', 'confirmed')],
    );
    const jeff = w.sid.get(JEFF) ?? '';
    const words = 'dropped out of the February meetup';
    const r = await applyNote(
      toApply(w.e, [
        {
          key: 'speakerDeclined',
          span: words,
          retracts: 'Basil',
          value: 'Basil Holloway',
          refId: jeff,
          display: '✕ speaker: Basil Holloway',
          confirmed: true,
        },
      ]),
      w.deps,
    );
    expect(r.written).toEqual(['✕ speaker: Basil Holloway']);
    const s = await w.speakers.findById(jeff);
    expect(s?.perEvent[0]).toMatchObject({ status: 'declined', statusReason: words });
    // Nothing of the event changed: the talk and the segment are kept.
    expect(r.event.version).toBe(w.e.version);
    expect(r.event.speakers?.[0]).toMatchObject({ speakerId: jeff, title: 'Vectors at scale' });
    expect(r.event.runOfShow).toHaveLength(1);
    const entry = w.speakers.ledger.entries.at(-1);
    expect(entry).toMatchObject({ entity: 'speaker', via: 'note', proposalId: NOTE_ID });
    expect(entry?.changes.find((c) => c.path === 'perEvent.0.status')).toMatchObject({
      before: 'confirmed',
      after: 'declined',
      source: { kind: 'note', quote: words },
    });

    // Left out of everything published; readiness skips them.
    const ctx: RecordContext = {
      event: r.event,
      venue: null,
      coHosts: [],
      speakers: new Map([
        [jeff, (await w.speakers.findById(jeff)) as Speaker],
        [w.sid.get(NUNO) ?? '', (await w.speakers.findById(w.sid.get(NUNO) ?? '')) as Speaker],
      ]),
      contacts: new Map(),
      organiser: { name: 'Org' },
      timeZone: TZ,
    };
    const brief = renderBrief(ctx);
    expect(brief).not.toContain('Basil Holloway');
    expect(brief).toContain('Nuno Reis');
    const posts = readiness(ctx, new Date('2026-12-16T10:00:00Z')).find(
      (x) => x.consumer === 'Speaker posts',
    );
    expect(posts?.parts?.map((p) => p.label)).toEqual(['Nuno Reis']);
    const all = JSON.stringify(readiness(ctx, new Date('2026-12-16T10:00:00Z')));
    expect(all).not.toContain('Basil Holloway');
    expect(renderShow(ctx)).toContain('speaker: Basil Holloway (declined: skipped)');
  });

  it('refused at Write from slides_received: said, nothing written for them', async () => {
    const w = await world({ speakers: [{ speakerId: JEFF }] }, [
      speaker(JEFF, 'Basil Holloway', 'slides_received'),
    ]);
    const jeff = w.sid.get(JEFF) ?? '';
    const r = await applyNote(
      toApply(w.e, [
        {
          key: 'speakerDeclined',
          span: 'dropped out',
          value: 'Basil Holloway',
          refId: jeff,
          display: 'x',
          confirmed: true,
        },
      ]),
      w.deps,
    );
    expect(r.skipped[0]).toContain('cannot go from "slides_received" to "declined"');
    expect((await w.speakers.findById(jeff))?.perEvent[0]?.status).toBe('slides_received');
  });

  it('a speaker write with no declaration is refused, and writes nothing', async () => {
    const speakers = new InMemorySpeakersRepository();
    await expect(
      speakers.insert({
        name: 'Nobody',
        emails: [],
        handles: {},
        topics: [],
        links: {},
        perEvent: [],
      }),
    ).rejects.toThrow(UndeclaredWriteError);
    expect(await speakers.count()).toBe(0);
  });
});

/** Read the note; if it asks which event, answer Yes to the first (February, the only one). */
async function readOn(h: Awaited<ReturnType<typeof buildIntake>>, id: string) {
  const p = await h.intake.process(id);
  if (p?.payload.kind === 'note' && p.payload.choosingEvent)
    return (await h.web(id, { t: 'yes', candidate: 0 })).proposal;
  return p;
}

describe('both surfaces: the note, its questions and Write', () => {
  it('a held co-host answered No longer becomes the retraction of what it names on the event', async () => {
    const h = await buildIntake({
      extraction: { ...NULLS, co_host: 'Lisbon JUG' },
    });
    const jug = await seed(() =>
      h.organisations.insert({
        name: 'Java User Group Lisbon',
        kind: 'user_group',
        aliases: ['Lisbon JUG'],
        contacts: [],
        history: [],
      }),
    );
    await seed(() =>
      h.admin.patch(h.feb._id, { coHostOrganisationIds: [jug._id], notes: 'Co-host: Lisbon JUG' }),
    );
    const { proposal } = await h.intake.submitNote({
      text: 'Lisbon JUG is not co-hosting the February meetup any more',
      surface: 'web',
      origin: { surface: 'web', clientId: 'client-0001' },
      receivedAt: h.clock.now.toISOString(),
    });
    let p = await readOn(h, proposal?._id ?? '');
    expect(p?.payload.kind === 'note' && p.payload.questions?.[0]?.kind).toBe('polarity');
    // "No longer" is the second option.
    const out = await h.web(p?._id ?? '', { t: 'answer', question: 0, option: 1 });
    p = out.proposal;
    const n = p?.payload.kind === 'note' ? p.payload : undefined;
    const live = n?.fields.filter((f) => !f.dropped) ?? [];
    expect(keys(live)).toEqual(['coHostRemoved', 'notesLineRemoved']);
    expect(live[0]?.span).toBe('Lisbon JUG is not co-hosting the February meetup any more');

    // Tick both on the page, Write from Telegram.
    await h.web(p?._id ?? '', {
      t: 'toggle',
      field: n?.fields.indexOf(live[0] as ProposedField) ?? 0,
      to: true,
    });
    await h.web(p?._id ?? '', {
      t: 'toggle',
      field: n?.fields.indexOf(live[1] as ProposedField) ?? 0,
      to: true,
    });
    await h.tap(900, p?._id ?? '', { t: 'write' });
    const after = await h.admin.find(h.feb._id);
    expect(after.coHostOrganisationIds).toEqual([]);
    expect(after.notes).toBe('');
    expect((await h.proposals.findById(p?._id ?? ''))?.state).toBe('written');
  });

  it('a single value answered No longer is not removed, and the answer says what removes it', async () => {
    const h = await buildIntake({ extraction: { ...NULLS, capacity: '50' } });
    const { proposal } = await h.intake.submitNote({
      text: 'capacity is no longer 50',
      surface: 'web',
      origin: { surface: 'web', clientId: 'client-0002' },
      receivedAt: h.clock.now.toISOString(),
    });
    await readOn(h, proposal?._id ?? '');
    const out = await h.web(proposal?._id ?? '', { t: 'answer', question: 0, option: 1 });
    const n = out.proposal?.payload.kind === 'note' ? out.proposal.payload : undefined;
    expect(n?.notes).toContain(
      `"50": not removed by a note. To clear it: npm run event -- set ${h.feb._id} --field capacity --clear`,
    );
    expect(n?.fields.every((f) => f.dropped)).toBe(true);
  });

  it('the model reported the retraction: proposed against the event its retracted name matches; a stale Write is refused', async () => {
    const h = await buildIntake({
      extraction: {
        ...NULLS,
        no_longer: [{ field: 'venue_name', name: 'NORVELA', words: 'is no longer NORVELA' }],
      },
    });
    const norvela = await seed(() =>
      h.organisations.insert({ name: 'NORVELA', kind: 'venue', contacts: [], history: [] }),
    );
    await seed(() =>
      h.admin.patch(h.feb._id, { venueOrganisationId: norvela._id, venue: { mode: 'physical' } }),
    );
    const { proposal } = await h.intake.submitNote({
      text: 'the venue for the meetup is no longer NORVELA',
      surface: 'telegram',
      origin: { surface: 'web', clientId: 'client-0003' },
      receivedAt: h.clock.now.toISOString(),
    });
    const p = await h.intake.process(proposal?._id ?? '');
    expect(p?.eventId).toBe(h.feb._id);
    const n = p?.payload.kind === 'note' ? p.payload : undefined;
    expect(keys(n?.fields ?? [])).toEqual(['venueRemoved', 'notesLineRemoved']);
    await h.web(p?._id ?? '', { t: 'toggle', field: 0, to: true });
    // The record changes elsewhere before Write.
    await seed(() => h.admin.patch(h.feb._id, { city: 'Lisbon' }));
    const w = await h.web(p?._id ?? '', { t: 'write' });
    expect(w.proposal?.state).toBe('cancelled');
    expect((await h.admin.find(h.feb._id)).venueOrganisationId).toBe(norvela._id);
  });
});

describe('the page: a value a note removed shows how, not a bare "(empty)"', () => {
  it('"removed 16 Dec by a note: … (was …)" for the venue; the co-host row lists the one that went', async () => {
    const w = await world({
      coHostOrganisationIds: [JUG, PY],
      venueOrganisationId: NORVELA,
      venue: { mode: 'physical' },
    });
    const r = await applyNote(
      toApply(w.e, [
        {
          key: 'venueRemoved',
          span: 'no longer NORVELA',
          value: 'NORVELA',
          refId: w.remap(NORVELA),
          display: 'x',
          confirmed: true,
        },
        {
          key: 'coHostRemoved',
          span: 'JUG is not co-hosting',
          value: 'Java User Group Lisbon',
          refId: w.remap(JUG),
          display: 'y',
          confirmed: true,
        },
      ]),
      w.deps,
    );
    const ledger: LedgerStore = {
      record: () => Promise.reject(new Error('read only')),
      all: () => Promise.resolve([]),
      forEntity: (entity: LedgerEntity, id: string) =>
        (entity === 'event'
          ? w.events.ledger
          : entity === 'speaker'
            ? w.speakers.ledger
            : w.organisations.ledger
        ).forEntity(entity, id),
    };
    const q = new RecordQueries({
      events: { findById: (id) => w.events.findById(id), list: () => w.admin.list() },
      context: async (e) => ({
        event: e,
        venue: null,
        coHosts: (
          await Promise.all(e.coHostOrganisationIds.map((id) => w.organisations.findById(id)))
        ).filter((o): o is Organisation => o !== null),
        speakers: new Map(),
        contacts: new Map(),
        organiser: {},
        timeZone: TZ,
      }),
      organisation: (id) => w.organisations.findById(id),
      ledger,
      proposals: new InMemoryProposalsRepository(),
      message: () => Promise.resolve(null),
      legacyNote: () => Promise.resolve(null),
      slides: () => Promise.resolve({ images: [], problem: null, deck: null }),
      timeZone: TZ,
      now: () => new Date('2026-12-16T10:00:00Z'),
      root: process.cwd(),
    });
    const view = await q.event(r.event._id);
    const rows = view?.groups.flatMap((g) => g.rows) ?? [];
    const venue = rows.find((x) => x.path === 'venueOrganisationId');
    expect(venue?.display).toBeNull();
    expect(venue?.removed?.[0]).toMatch(
      /^removed \d+ \w+ \d{4} by a note: "no longer NORVELA" \(was: NORVELA\)$/,
    );
    const host = (id: string) =>
      rows.find((x) => x.path === `coHostOrganisationIds.${w.remap(id)}`);
    expect(host(PY)?.display).toBe('Lisbon Python User Group');
    // Its own source, not the note that removed the other one.
    expect(JSON.stringify(host(PY)?.source)).not.toContain('JUG is not co-hosting');
    expect(host(PY)?.source).not.toBeNull();
    expect(host(JUG)?.display).toBeNull();
    expect(host(JUG)?.removed?.[0]).toContain(
      'by a note: "JUG is not co-hosting" (was: Java User Group Lisbon)',
    );
  });
});
