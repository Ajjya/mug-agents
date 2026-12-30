import { Logger } from '@nestjs/common';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COLLECTIONS, ensureIndexes } from '../../src/mongo/indexes.js';
import { declareWrite, leaves } from '../../src/record/provenance.js';
import { MongoEventsRepository } from '../../src/repositories/events.repository.js';
import { MongoSpeakersRepository } from '../../src/repositories/speakers.repository.js';
import { ANA, BEA } from '../support/deck-fixtures.js';
import { openTestMongo, type TestMongo } from '../support/mongo-test.js';

const TYPED = { via: 'typed', source: { kind: 'typed', command: 'test' } } as const;
let mongo: TestMongo;
beforeAll(async () => {
  mongo = await openTestMongo();
  // One entry per version: what the ledger's order of writes rests on.
  await ensureIndexes(mongo.db, new Logger('test'));
});
afterAll(async () => {
  await mongo.close();
});

describe('M12: a talk with co-speakers, stored', () => {
  it('their ids are stored as ids and read back in order; a segment needs no runner', async () => {
    const events = new MongoEventsRepository(mongo.db);
    const runOfShow = [{ kind: 'speaker' as const, speakerId: BEA, coSpeakerIds: [ANA] }];
    const e = await declareWrite(TYPED, () =>
      events.insert({
        title: 'Sample',
        phase: 'planning',
        coHostOrganisationIds: [],
        agenda: [],
        runOfShow,
      }),
    );
    expect((await events.findById(e._id))?.runOfShow).toEqual(runOfShow);
    const raw = await mongo.db.collection(COLLECTIONS.events).findOne({ _id: new ObjectId(e._id) });
    const [segment] = raw?.['runOfShow'] as { coSpeakerIds: unknown[] }[];
    expect(segment?.coSpeakerIds[0]).toBeInstanceOf(ObjectId);
  });
});

describe('the ledger is written before the record, in MongoDB', () => {
  const by = (command: string) => ({ via: 'typed', source: { kind: 'typed', command } }) as const;
  const make = async () => {
    const events = new MongoEventsRepository(mongo.db);
    const e = await declareWrite(TYPED, () =>
      events.insert({ title: 'E', phase: 'planning', coHostOrganisationIds: [], agenda: [] }),
    );
    return { events, e };
  };

  it('each entry holds what was stored, normalised as it was stored', async () => {
    const { events, e } = await make();
    const after = await declareWrite(TYPED, () =>
      events.updateById(
        e._id,
        { coHostOrganisationIds: [ANA.toUpperCase()], date: '2027-02-23T18:00:00Z', title: ' F ' },
        1,
      ),
    );
    if (!after) throw new Error('not written');
    const entries = await events.ledger.forEntity('event', e._id);
    const now = new Map(entries.flatMap((x) => x.changes.map((c) => [c.path, c.after] as const)));
    expect(now).toEqual(leaves(after));
  });

  it('what a crash left is taken over by the next write, and kept', async () => {
    const { events, e } = await make();
    await events.ledger.record({
      entity: 'event',
      entityId: e._id,
      versionBefore: 1,
      versionAfter: 2,
      at: '2026-12-16T10:00:00.000Z',
      via: 'note',
      proposalId: ANA,
      changes: [{ path: 'title', before: 'E', after: 'Lost', source: by('lost').source }],
    });
    await declareWrite(by('real'), () => events.updateById(e._id, { title: 'N' }, 1));
    const entry = (await events.ledger.forEntity('event', e._id, 2)).at(-1);
    expect(entry).toMatchObject({ via: 'typed', changes: [{ after: 'N' }] });
    expect(entry?.proposalId).toBeUndefined();
    expect(entry?.earlier).toMatchObject([{ proposalId: ANA, changes: [{ after: 'Lost' }] }]);
  });

  it('writers at the same moment: every one lands, each version with its own source', async () => {
    const { events, e } = await make();
    await Promise.all(
      ['a', 'b', 'c'].map((c) =>
        declareWrite(by(c), () =>
          events.updateWithRetry(e._id, () => ({ title: c }), { attempts: 20 }),
        ),
      ),
    );
    const now = await events.findById(e._id);
    expect(now?.version).toBe(4);
    const entries = await events.ledger.forEntity('event', e._id, 4);
    expect(entries.map((x) => x.versionAfter).sort()).toEqual([1, 2, 3, 4]);
    for (const x of entries.slice(1))
      expect(x.changes[0]?.source).toMatchObject({ command: x.changes[0]?.after });
    expect(entries.find((x) => x.versionAfter === 4)?.changes[0]?.after).toBe(now?.title);
  });

  it('the daily run and a note on the same speaker at the same moment: both land, neither is refused', async () => {
    const speakers = new MongoSpeakersRepository(mongo.db);
    const sp = await declareWrite(TYPED, () =>
      speakers.insert({
        name: 'Ana Ferreira',
        emails: [],
        handles: {},
        topics: [],
        links: {},
        perEvent: [{ eventId: ANA, status: 'invited', updatedAt: '2026-12-01T00:00:00.000Z' }],
      }),
    );
    for (let i = 1; i <= 20; i++) {
      const mail = new Date(Date.UTC(2026, 11, i)).toISOString();
      await Promise.all([
        declareWrite(by('linker'), () =>
          speakers.updateWithRetry(sp._id, (s) => ({
            perEvent: s.perEvent.map((x) => ({ ...x, lastInboundAt: mail })),
          })),
        ),
        declareWrite(by('note'), () =>
          speakers.updateWithRetry(sp._id, () => ({ preferredName: `Ana ${String(i)}` })),
        ),
      ]);
      const now = await speakers.findById(sp._id);
      expect(now?.version).toBe(1 + 2 * i);
      expect(now?.preferredName).toBe(`Ana ${String(i)}`);
      expect(now?.perEvent[0]?.lastInboundAt).toBe(mail);
    }
  });
});
