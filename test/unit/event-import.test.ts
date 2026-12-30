import { describe, expect, it } from 'vitest';
import { readDocx } from '../../src/events/docx.js';
import { parseEventDocument, type Source } from '../../src/events/import-document.js';
import {
  planImport,
  unplacedAfter,
  type Effect,
  type ImportLookups,
  type Proposal,
} from '../../src/events/import-plan.js';
import { applyImport } from '../../src/events/import-apply.js';
import { EventAdmin } from '../../src/events/event-admin.js';
import { localToUtcIso } from '../../src/events/local-time.js';
import { fakeDocx, SAMPLE_EVENT_DOC } from '../support/docx-builder.js';
import {
  FIXTURE_WRITES,
  InMemoryEventsRepository,
  InMemoryOrganisationsRepository,
  InMemorySpeakersRepository,
} from '../support/in-memory.repositories.js';

const doc = parseEventDocument(readDocx(fakeDocx(SAMPLE_EVENT_DOC)));

const lookups = (over: Partial<ImportLookups> = {}): ImportLookups => ({
  speakers: [
    { _id: 'aaaaaaaaaaaaaaaaaaaaaaa1', name: 'Perpetua Quill', handles: {} },
    { _id: 'aaaaaaaaaaaaaaaaaaaaaaa2', name: 'Barnaby Hostley', handles: {} },
  ],
  organisations: [
    {
      _id: 'bbbbbbbbbbbbbbbbbbbbbbb1',
      name: 'Cogwheel Works',
      kind: 'venue',
      address: 'Rua das Flores 1, 1000-001 Lisboa',
    },
    { _id: 'bbbbbbbbbbbbbbbbbbbbbbb2', name: 'Sample Guild', kind: 'user_group' },
    { _id: 'bbbbbbbbbbbbbbbbbbbbbbb3', name: 'MongoDB User Group Lisbon', kind: 'user_group' },
  ],
  contacts: [
    { _id: 'ccccccccccccccccccccccc1', name: 'Wendeline Gooseberry', role: 'coorganiser' },
    { _id: 'ccccccccccccccccccccccc2', name: 'Rowena Blythe', role: 'ex_coorganiser' },
    { _id: 'ccccccccccccccccccccccc3', name: 'Ottoline Venue', role: 'venue' },
  ],
  today: '2026-12-11',
  ownGroupName: 'MongoDB User Group Lisbon',
  ...over,
});

const byKey = (ps: Proposal[], key: string): Proposal | undefined => ps.find((p) => p.key === key);

describe('import: the document is read in code, field by field, each value a span of its line', () => {
  it('every string value is a verbatim span of the line it names as its source', () => {
    const plan = planImport(doc, lookups());
    const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();
    for (const p of plan.proposals) {
      for (const o of p.options) {
        for (const e of o.effects) {
          // Parsed values (times, minutes, booleans) are read FROM a span; text values ARE spans.
          const v =
            e.t === 'listing' ||
            e.t === 'talk' ||
            e.t === 'outroLine' ||
            (e.t === 'event' && e.field === 'city')
              ? e.value
              : undefined;
          if (typeof v !== 'string') continue;
          // A multi-line value: every piece is a span of one of its sources.
          for (const piece of v.split(/\n+/)) {
            expect(
              o.sources.some((s: Source) => collapse(s.line).includes(collapse(piece))),
              `${p.key}: ${piece}`,
            ).toBe(true);
          }
        }
      }
    }
  });

  it('finds the listing, the details and the speaker blocks', () => {
    expect(doc.listing.headline?.value).toMatch(/^Join us for a joint edition/);
    expect(doc.listing.foodProvided?.value).toBe(true);
    expect(doc.listing.free?.value).toBe(true);
    expect(doc.listing.communityPageUrl?.value).toBe(
      'https://www.linkedin.com/company/sample-group',
    );
    expect(doc.listing.speakerFormUrl?.value).toBe('https://forms.invalid/speak');
    expect(doc.startTime?.value).toBe('18:30');
    expect(doc.endTime?.value).toBe('21:00');
    expect(doc.venueName?.value).toBe('Cogwheel Works');
    expect(doc.city?.value).toBe('Lisboa');
    const pq = doc.speakers.find((s) => s.name.value === 'Perpetua Quill');
    expect(pq?.abstract?.value).toBe(
      'Indexes are a promise you make to your future queries.\n\nThis talk keeps that promise.',
    );
    expect(pq?.aboutTheAuthor?.value).toBe('Perpetua tends large collections and small teams.');
    expect(pq?.durationMinutes?.value).toBe(30);
    expect(pq?.affiliation?.value).toBe('Staff Engineer at Marmalade Systems');
  });

  it('lists every line it could not place: that list is the real output', () => {
    const plan = planImport(doc, lookups());
    // Free text after the details is offered line by line as the listing's closing text...
    const outro = plan.proposals.filter((p) => p.key.startsWith('listing.outro:'));
    expect(outro.map((p) => p.options[0]?.display)).toEqual([
      '💬 Come and meet the community.',
      '*** 👉 Register now — it’s FREE ***',
      'A stray sentence that belongs to no field: the parking code is 4417.',
    ]);
    // ...and the line the organiser rejects is reported as having nowhere to go.
    const chosen = new Map(outro.slice(0, 2).map((p) => [p.key, 0]));
    expect(unplacedAfter(plan, chosen).map((u) => u.line)).toEqual([
      'A stray sentence that belongs to no field: the parking code is 4417.',
    ]);
    expect(plan.report.absent.join(' ')).toMatch(/registration link/);
  });

  it('a line in a speaker block under no label is unplaced', () => {
    const odd = parseEventDocument(
      readDocx(
        fakeDocx([
          { lines: ['Speaker: Ana Example', 'Language: English'] },
          { lines: ['Slides will be shared after the talk.'] },
        ]),
      ),
    );
    expect(odd.unplaced.map((u) => u.line)).toEqual(['Slides will be shared after the talk.']);
  });

  it('a title written two ways is a CONFLICT: both offered, none preferred', () => {
    const plan = planImport(doc, lookups());
    const t = byKey(plan.proposals, 'speaker:perpetua quill:title');
    expect(t?.label).toMatch(/CONFLICT/);
    expect(t?.options.map((o) => o.display)).toEqual([
      'Indexes, and Why They Matter',
      'Indexes and Why They Matter',
    ]);
    // A single spelling is not a conflict.
    expect(byKey(plan.proposals, 'speaker:ignatius fog:title')?.options).toHaveLength(1);
  });

  it('never assumes the year: the candidates are offered with their weekday', () => {
    const plan = planImport(doc, lookups());
    const d = byKey(plan.proposals, 'date');
    expect(d?.label).toMatch(/no year/);
    expect(d?.options.map((o) => o.display)).toEqual([
      '2025-05-12 (Monday)',
      '2026-05-12 (Tuesday)',
      '2027-05-12 (Wednesday)',
    ]);
  });

  it('a person listed with no talk is the host talk presenter, not a speaker with empty fields', () => {
    const plan = planImport(doc, lookups());
    expect(byKey(plan.proposals, 'speaker:barnaby hostley')).toBeUndefined();
    const p = byKey(plan.proposals, 'presenter:barnaby hostley');
    expect(p?.options[0]?.effects).toEqual([
      { t: 'presenter', ref: { speakerId: 'aaaaaaaaaaaaaaaaaaaaaaa2' } },
    ]);
  });

  it('runBy is a co-organiser contact where one matches, free text otherwise, and free text is reported', () => {
    const plan = planImport(doc, lookups());
    const runBys = plan.proposals
      .filter((p) => p.key.startsWith('runOfShow:'))
      .map((p) => (p.options[0]?.effects[0] as Extract<Effect, { t: 'runOfShow' }>).runBy);
    expect(runBys[0]).toEqual({ contactId: 'ccccccccccccccccccccccc1' }); // Wendeline: coorganiser
    expect(runBys[1]).toEqual({ contactId: 'ccccccccccccccccccccccc2' }); // Rowena: ex_coorganiser
    expect(runBys[3]).toEqual({ name: 'Ottoline' }); // a venue contact is not a co-organiser
    expect(plan.report.freeTextPeople.map((p) => p.name)).toEqual(['Ottoline']);
  });

  it('a misspelt speaker in the run of show is matched approximately, and says so', () => {
    const plan = planImport(doc, lookups());
    const seg = byKey(plan.proposals, 'runOfShow:2');
    expect(seg?.options[0]?.display).toMatch(/written "Perpetua Quil": matched approximately/);
    expect((seg?.options[0]?.effects[0] as Extract<Effect, { t: 'runOfShow' }>).speakerKey).toBe(
      'perpetua quill',
    );
  });

  it('a speaker not stored is proposed as a new person, separately', () => {
    const plan = planImport(doc, lookups());
    const who = byKey(plan.proposals, 'speaker:ignatius fog');
    expect(who?.options[0]?.effects).toEqual([
      {
        t: 'createSpeaker',
        key: 'ignatius fog',
        name: 'Ignatius Fog',
        linkedin: 'https://www.linkedin.com/in/ignatius-fog/',
      },
    ]);
  });

  it('names the co-host from the listing text, and never our own group or the venue', () => {
    const plan = planImport(doc, lookups());
    const cohosts = plan.proposals.filter((p) => p.key.startsWith('cohost:'));
    expect(cohosts.map((p) => p.key)).toEqual(['cohost:bbbbbbbbbbbbbbbbbbbbbbb2']);
  });
});

describe('import: applying writes exactly what was accepted', () => {
  async function run(accept: (p: Proposal) => number | undefined) {
    const events = new InMemoryEventsRepository(FIXTURE_WRITES);
    const speakers = new InMemorySpeakersRepository(FIXTURE_WRITES);
    const organisations = new InMemoryOrganisationsRepository(FIXTURE_WRITES);
    const pq = await speakers.insert({
      name: 'Perpetua Quill',
      emails: [],
      handles: {},
      topics: [],
      links: {},
      perEvent: [],
    });
    const venue = await organisations.insert({
      name: 'Cogwheel Works',
      kind: 'venue',
      contacts: [],
      history: [],
      address: 'Rua das Flores 1, 1000-001 Lisboa',
    });
    const plan = planImport(
      doc,
      lookups({
        speakers: [{ _id: pq._id, name: pq.name, handles: {} }],
        organisations: [{ _id: venue._id, name: venue.name, kind: 'venue' }],
      }),
    );
    const accepted: Effect[] = [];
    for (const p of plan.proposals) {
      const k = accept(p);
      if (k !== undefined) accepted.push(...(p.options[k]?.effects ?? []));
    }
    const apply = () =>
      applyImport(
        accepted,
        { create: { title: 'Sample spring meetup' } },
        {
          admin: new EventAdmin(events, 'Europe/Lisbon'),
          speakers,
          organisations,
          timeZone: 'Europe/Lisbon',
          now: () => new Date('2026-12-11T12:00:00Z'),
          provenance: { file: 'sample-spring-meetup.docx' },
        },
      );
    const r = await apply();
    return { r, speakers, pq, apply };
  }

  it('creates the event from the document, with the chosen year and title variant', async () => {
    const { r, speakers, pq } = await run((p) => {
      if (p.key === 'date') return 1; // 2026
      if (p.key === 'speaker:perpetua quill:title') return 1; // the block's spelling
      return 0;
    });
    const e = r.event;
    expect(e.date).toBe(localToUtcIso('2026-05-12', '18:30', 'Europe/Lisbon'));
    expect(e.date).toBe('2026-05-12T17:30:00.000Z'); // WEST, UTC+1
    expect(e.phase).toBe('done'); // in the past
    expect(e.venue).toEqual({ mode: 'physical' });
    const talk = e.speakers?.find((t) => t.speakerId === pq._id);
    expect(talk?.title).toBe('Indexes and Why They Matter');
    expect(talk).not.toHaveProperty('name'); // the person's name lives on the speaker
    expect(r.created.speakers).toHaveLength(1); // Ignatius Fog, accepted as a new person
    const stored = await speakers.findById(pq._id);
    expect(stored?.perEvent).toEqual([
      { eventId: e._id, status: 'confirmed', updatedAt: '2026-12-11T12:00:00.000Z' },
    ]);
    expect(stored?.handles.linkedin).toBe('https://www.linkedin.com/in/perpetua-quill/');
    expect(e.runOfShow?.map((s) => s.kind)).toEqual([
      'opening',
      'host_talk',
      'speaker',
      'speaker',
      'quiz_announce',
      'quiz',
      'closing',
    ]);
    expect(e.runOfShow?.[1]?.presenter).toEqual({ name: 'Barnaby Hostley' });
  });

  it('the same document imported twice: the second is refused before any speaker is written', async () => {
    const { speakers, apply } = await run(() => 0);
    const before = (await speakers.findMany({ limit: 200 })).items.length;
    await expect(apply()).rejects.toThrow(/already exists/);
    expect((await speakers.findMany({ limit: 200 })).items).toHaveLength(before);
  });

  it('a skipped conflict leaves the title empty; a rejected speaker drops their fields and says so', async () => {
    const { r } = await run((p) => {
      if (p.key === 'speaker:perpetua quill:title') return undefined;
      if (p.key === 'speaker:ignatius fog') return undefined;
      return 0;
    });
    const titles = (r.event.speakers ?? []).map((t) => t.title);
    expect(titles).toEqual([undefined]);
    expect(r.dropped.some((d) => d.includes('ignatius fog'))).toBe(true);
  });
});
