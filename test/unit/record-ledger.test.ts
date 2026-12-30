import { describe, expect, it } from 'vitest';
import { EventAdmin } from '../../src/events/event-admin.js';
import { applyNote } from '../../src/intake/note/apply.js';
import { changesFor, InMemoryLedger, WriteUnderWayError } from '../../src/record/ledger.js';
import {
  declareWrite,
  diffLeaves,
  leaves,
  perCoHost,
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
import { VersionConflictError } from '../../src/repositories/base.repository.js';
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
      'coHostOrganisationIds.a',
      'coHostOrganisationIds.b',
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
    const admin = new EventAdmin(events, 'Europe/Lisbon');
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

describe('each co-host has its own source', () => {
  const src = (command: string) => ({ kind: 'typed' as const, command });
  it('an entry of before, with the whole list, is read as what it added and took off', () => {
    const list = 'coHostOrganisationIds';
    expect(perCoHost([{ path: list, after: ['a'], source: src('add a') }])).toEqual([
      { path: `${list}.a`, after: 'a', source: src('add a') },
    ]);
    // Removing b says nothing about a, which it only kept.
    expect(
      perCoHost([{ path: list, before: ['a', 'b'], after: ['a'], source: src('rm b') }]),
    ).toEqual([{ path: `${list}.b`, before: 'b', source: src('rm b') }]);
    const other = [{ path: 'title', after: 'x', source: src('t') }];
    expect(perCoHost(other)).toEqual(other);
  });
});

describe('the ledger entry is written first, then the record', () => {
  const ID = { title: 'E', phase: 'planning' as const, coHostOrganisationIds: [], agenda: [] };
  const by = (command: string): WriteDeclaration => ({
    via: 'typed',
    source: { kind: 'typed', command },
  });
  /** An event, and what a process that died between its two writes left: an entry for version 2. */
  const crashed = async (at: string) => {
    const events = new InMemoryEventsRepository();
    const e = await declareWrite(by('create'), () => events.insert(ID));
    await events.ledger.record({
      entity: 'event',
      entityId: e._id,
      versionBefore: 1,
      versionAfter: 2,
      at,
      via: 'typed',
      changes: [
        { path: 'title', before: 'E', after: 'Lost', source: { kind: 'typed', command: 'lost' } },
      ],
    });
    return { events, e };
  };

  it('a failing ledger leaves the record as it was', async () => {
    const events = new InMemoryEventsRepository();
    const e = await declareWrite(by('create'), () => events.insert(ID));
    events.ledger.record = () => Promise.reject(new Error('ledger down'));
    await expect(
      declareWrite(by('x'), () => events.updateById(e._id, { title: 'N' }, 1)),
    ).rejects.toThrow('ledger down');
    expect((await events.findById(e._id))?.title).toBe('E');
    await expect(declareWrite(by('x'), () => events.insert(ID))).rejects.toThrow('ledger down');
    expect(await events.count()).toBe(1);
  });

  it('what a crash left is no source, and does not lock the event: the next write takes its place and keeps it', async () => {
    const { events, e } = await crashed('2026-12-16T10:00:00.000Z');
    expect(await events.ledger.forEntity('event', e._id, 1)).toHaveLength(1);
    const after = await declareWrite(by('real'), () => events.updateById(e._id, { title: 'N' }, 1));
    expect(after?.version).toBe(2);
    const [, entry, ...rest] = await events.ledger.forEntity('event', e._id, 2);
    expect(rest).toEqual([]);
    expect(entry?.changes[0]).toMatchObject({ after: 'N', source: { command: 'real' } });
    expect(entry?.earlier?.[0]?.changes[0]?.after).toBe('Lost');
  });

  it('an entry only just written may be a write under way: refused as that, not taken over', async () => {
    const { events, e } = await crashed(new Date().toISOString());
    await expect(
      declareWrite(by('real'), () => events.updateById(e._id, { title: 'N' }, 1)),
    ).rejects.toBeInstanceOf(WriteUnderWayError);
    expect((await events.ledger.slot('event', e._id, 2))?.changes[0]?.after).toBe('Lost');
  });

  it('a write the record refuses frees its version at once; a stale one records nothing', async () => {
    const events = new InMemoryEventsRepository();
    const e = await declareWrite(by('create'), () => events.insert(ID));
    await expect(declareWrite(by('empty'), () => events.updateById(e._id, {}, 1))).rejects.toThrow(
      'at least one field',
    );
    expect(
      await declareWrite(by('ok'), () => events.updateById(e._id, { title: 'N' }, 1)),
    ).toMatchObject({ version: 2 });
    await expect(
      declareWrite(by('stale'), () => events.updateById(e._id, { title: 'O' }, 1)),
    ).rejects.toBeInstanceOf(VersionConflictError);
    expect(events.ledger.entries).toHaveLength(2);
  });
});
