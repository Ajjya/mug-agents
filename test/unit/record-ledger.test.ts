import { describe, expect, it } from 'vitest';
import { EventAdmin } from '../../src/events/event-admin.js';
import { applyNote } from '../../src/intake/note/apply.js';
import { changesFor, InMemoryLedger } from '../../src/record/ledger.js';
import {
  declareWrite,
  diffLeaves,
  leaves,
  sourceFor,
  typedCommand,
  UndeclaredWriteError,
  type WriteDeclaration,
} from '../../src/record/provenance.js';
import {
  FIXTURE_WRITES,
  InMemoryEventsRepository,
  InMemoryOrganisationsRepository,
  InMemorySpeakersRepository,
} from '../support/in-memory.repositories.js';
import { SEED } from '../support/intake-harness.js';

const T = '2026-12-16T10:00:00.000Z';

describe('the ledger: every write declares where its values come from', () => {
  it('a write with no declaration is refused and writes nothing (the in-memory repository, like Mongo)', async () => {
    const events = new InMemoryEventsRepository();
    await expect(
      events.insert({ title: 'x', phase: 'idea', coHostOrganisationIds: [], agenda: [] }),
    ).rejects.toBeInstanceOf(UndeclaredWriteError);
    expect(await events.count()).toBe(0);
    expect(events.ledger.entries).toEqual([]);
  });

  it('leaves: objects walked, talks by speaker, other object lists by position, plain lists whole', () => {
    const l = leaves({
      _id: 'x',
      version: 3,
      title: 't',
      capacity: { value: 60, source: { kind: 'organiser' } },
      coHostOrganisationIds: ['a', 'b'],
      speakers: [{ speakerId: 'ABC', title: 'Talk' }],
      expenses: [{ merchant: 'M', reasons: ['r'] }],
    });
    expect([...l.keys()].sort()).toEqual([
      'capacity.source.kind',
      'capacity.value',
      'coHostOrganisationIds',
      'expenses.0.merchant',
      'expenses.0.reasons',
      'speakers.abc.speakerId',
      'speakers.abc.title',
      'title',
    ]);
    expect(diffLeaves({ title: 'a', city: 'L' }, { title: 'b', city: 'L' })).toEqual([
      { path: 'title', before: 'a', after: 'b' },
    ]);
  });

  it('a path takes the longest declared prefix that covers it; a path nothing covers is refused', () => {
    const d: WriteDeclaration = {
      via: 'note',
      byPath: {
        capacity: { kind: 'typed', command: 'cap' },
        'capacity.value': { kind: 'typed', command: 'value' },
      },
    };
    expect(sourceFor(d, 'capacity.value')).toEqual({ kind: 'typed', command: 'value' });
    expect(sourceFor(d, 'capacity.source.kind')).toEqual({ kind: 'typed', command: 'cap' });
    expect(sourceFor(d, 'capacityX')).toBeUndefined();
    expect(() => changesFor(d, 'w', { city: 'a' }, { city: 'b' })).toThrow(UndeclaredWriteError);
  });

  it('a hand-run command is recorded as typed, as it was typed', () => {
    expect(
      typedCommand([
        'node',
        '/x/dist-scripts/scripts/event.js',
        'set',
        'abc',
        '--field',
        'capacity',
        '--value',
        '60',
      ]),
    ).toBe('npm run event -- set abc --field capacity --value 60');
    expect(typedCommand(['node', '/x/event.js', 'venue', 'abc', '--name', 'Cogwheel Hall'])).toBe(
      'npm run event -- venue abc --name "Cogwheel Hall"',
    );
  });

  it('a declaration holding a bank detail is refused before anything is written', async () => {
    const iban = ['PT50', '0002', '0123', '1234', '5678', '9015', '4'].join(' ');
    await expect(
      declareWrite({ via: 'typed', source: { kind: 'typed', command: `pay ${iban}` } }, () =>
        Promise.resolve(1),
      ),
    ).rejects.toThrow();
  });

  it("a note's Write records each field's own span, and the new venue's own span on the organisation", async () => {
    const events = new InMemoryEventsRepository();
    const organisations = new InMemoryOrganisationsRepository();
    const admin = new EventAdmin(events);
    const e = await declareWrite(SEED, () =>
      admin.create({ title: 'E', phase: 'planning', coHostOrganisationIds: [], agenda: [] }),
    );
    const P = 'dddddddddddddddddddddddd';
    await applyNote(
      {
        _id: P,
        eventId: e._id,
        baseVersion: e.version,
        surface: 'web',
        payload: {
          kind: 'note',
          text: 'NORVELA at Rua Augusta 1, fits 60, in Lisbon',
          receivedAt: T,
          candidates: [],
          notes: [],
          fields: [
            {
              key: 'venue',
              span: 'NORVELA',
              value: 'NORVELA',
              display: 'venue',
              confirmed: true,
              unknownOrg: true,
              orgKind: 'venue',
            },
            {
              key: 'venueAddress',
              span: 'Rua Augusta 1',
              value: 'Rua Augusta 1',
              display: 'a',
              confirmed: true,
            },
            { key: 'capacity', span: 'fits 60', value: '60', display: 'c', confirmed: true },
            { key: 'city', span: 'in Lisbon', value: 'Lisbon', display: 'city', confirmed: true },
          ],
        },
      },
      {
        admin,
        organisations,
        speakers: new InMemorySpeakersRepository(FIXTURE_WRITES),
        timeZone: 'Europe/Lisbon',
        now: () => new Date(T),
      },
    );
    const ev = events.ledger.entries.at(-1);
    const by = (p: string) => ev?.changes.find((c) => c.path === p)?.source;
    expect(ev?.via).toBe('note');
    expect(ev?.proposalId).toBe(P);
    expect(by('capacity.value')).toMatchObject({ kind: 'note', quote: 'fits 60', surface: 'web' });
    expect(by('city')).toMatchObject({ kind: 'note', quote: 'in Lisbon' });
    expect(by('venueOrganisationId')).toMatchObject({ kind: 'note', quote: 'NORVELA' });
    const orgChanges = organisations.ledger.entries.flatMap((x) => x.changes);
    expect(orgChanges.find((c) => c.path === 'name')?.source).toMatchObject({ quote: 'NORVELA' });
    expect(orgChanges.find((c) => c.path === 'address')?.source).toMatchObject({
      quote: 'Rua Augusta 1',
    });
  });

  it('the in-memory ledger keeps entries per entity, oldest first', async () => {
    const l = new InMemoryLedger();
    const id = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    await l.record({
      entity: 'event',
      entityId: id,
      versionBefore: 0,
      versionAfter: 1,
      at: T,
      via: 'seed',
      changes: [],
    });
    await l.record({
      entity: 'event',
      entityId: id,
      versionBefore: 1,
      versionAfter: 2,
      at: T,
      via: 'seed',
      changes: [],
    });
    expect((await l.forEntity('event', id.toUpperCase())).map((e) => e.versionAfter)).toEqual([
      1, 2,
    ]);
  });
});
