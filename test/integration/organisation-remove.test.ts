import { Logger } from '@nestjs/common';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EventAdmin } from '../../src/events/event-admin.js';
import { COLLECTIONS, ensureIndexes } from '../../src/mongo/indexes.js';
import { MongoLedger } from '../../src/record/ledger.js';
import { declareWrite, UndeclaredWriteError } from '../../src/record/provenance.js';
import { MongoEventsRepository } from '../../src/repositories/events.repository.js';
import { organisationReferences } from '../../src/repositories/organisation-references.js';
import { MongoOrganisationsRepository } from '../../src/repositories/organisations.repository.js';
import {
  OrganisationInUseError,
  takeOutUnreferencedOrganisation,
} from '../../scripts/organisation-remove.js';
import { openTestMongo, type TestMongo } from '../support/mongo-test.js';

/**
 * 16 Dec: an organisation leaves the database only when nothing refers to it, by one guarded path, and the ledger
 * keeps it as it was.
 */
const TYPED = {
  via: 'typed',
  source: { kind: 'typed', command: 'npm run events -- organisation-remove <id>' },
} as const;
const SEED = { via: 'seed', source: { kind: 'seed', file: 'test fixture' } } as const;

let mongo: TestMongo;
let orgs: MongoOrganisationsRepository;
let ledger: MongoLedger;
beforeAll(async () => {
  mongo = await openTestMongo();
  await ensureIndexes(mongo.db, new Logger('test'));
  orgs = new MongoOrganisationsRepository(mongo.db);
  ledger = new MongoLedger(mongo.db);
});
afterAll(async () => {
  await mongo.close();
});

const org = (name: string) =>
  declareWrite(SEED, () =>
    orgs.insert({
      name,
      kind: 'user_group',
      contacts: [],
      history: [],
      aliases: [`${name} alias`],
    }),
  );

describe('removing an organisation: only when nothing refers to it', () => {
  it('refused while an event, a contact, linked mail or an open note refers to it, naming each; nothing removed', async () => {
    const o = await org('Referred To Group');
    const admin = new EventAdmin(new MongoEventsRepository(mongo.db), 'Europe/Lisbon');
    const e = await declareWrite(SEED, () =>
      admin.create({
        title: 'Co-hosted',
        phase: 'planning',
        coHostOrganisationIds: [o._id],
        agenda: [],
      }),
    );
    const oid = new ObjectId(o._id);
    await mongo.db
      .collection(COLLECTIONS.contacts)
      .insertOne({ name: 'Ana', address: 'ana@example.invalid', organisationId: oid });
    await mongo.db
      .collection(COLLECTIONS.inboundMessages)
      .insertOne({ subject: 'x', linkedOrganisationId: oid });
    await mongo.db.collection(COLLECTIONS.proposals).insertOne({
      state: 'pending',
      payload: { kind: 'note', fields: [{ key: 'coHost', nearOrgs: [{ id: oid }] }] },
    });
    await mongo.db.collection(COLLECTIONS.proposals).insertOne({
      state: 'cancelled',
      payload: { kind: 'note', fields: [{ key: 'coHost', refId: oid }] },
    });

    const refs = (await organisationReferences(mongo.db, o._id)).map((r) => r.what);
    expect(refs).toEqual([
      `event ${e._id} "Co-hosted" (co-host)`,
      expect.stringMatching(/^contact [0-9a-f]{24} "Ana"$/),
      '1 inbound message(s) linked to it',
      expect.stringMatching(/^open note [0-9a-f]{24} \(in the queue\)$/),
    ]);
    const err = await declareWrite(TYPED, () =>
      takeOutUnreferencedOrganisation(mongo.db, o._id, o.version),
    ).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(OrganisationInUseError);
    expect((err as Error).message).toContain('"Co-hosted" (co-host)');
    expect(await orgs.findById(o._id)).toMatchObject({ name: 'Referred To Group' });
    expect(await ledger.forEntity('organisation', o._id)).toHaveLength(1);
  });

  it('a venue counts too', async () => {
    const o = await org('Venue Place');
    await declareWrite(SEED, () =>
      new EventAdmin(new MongoEventsRepository(mongo.db), 'Europe/Lisbon').create({
        title: 'Hosted',
        phase: 'planning',
        venueOrganisationId: o._id,
        coHostOrganisationIds: [],
        agenda: [],
      }),
    );
    expect((await organisationReferences(mongo.db, o._id)).map((r) => r.what)).toEqual([
      expect.stringMatching(/"Hosted" \(venue\)$/),
    ]);
  });

  it('unreferenced: removed, declared, and the ledger keeps every leaf as it was', async () => {
    const o = await org('Stray Group');
    await expect(
      takeOutUnreferencedOrganisation(mongo.db, o._id, o.version),
    ).rejects.toBeInstanceOf(UndeclaredWriteError);
    await declareWrite(TYPED, () => takeOutUnreferencedOrganisation(mongo.db, o._id, o.version));
    expect(await orgs.findById(o._id)).toBeNull();
    const [, removal, ...rest] = await ledger.forEntity('organisation', o._id);
    expect(rest).toEqual([]);
    expect(removal).toMatchObject({
      via: 'typed',
      removed: true,
      versionBefore: 1,
      versionAfter: 2,
    });
    expect(Object.fromEntries((removal?.changes ?? []).map((c) => [c.path, c.before]))).toEqual({
      name: 'Stray Group',
      kind: 'user_group',
      contacts: [],
      history: [],
      aliases: ['Stray Group alias'],
    });
    expect(removal?.changes.every((c) => c.after === undefined && c.source.kind === 'typed')).toBe(
      true,
    );
  });

  it('a stale version is refused; a failed ledger entry puts the organisation back exactly as it was', async () => {
    const o = await org('Kept Group');
    await expect(
      declareWrite(TYPED, () => takeOutUnreferencedOrganisation(mongo.db, o._id, o.version + 1)),
    ).rejects.toThrow('changed since it was read');
    const raw = await mongo.db
      .collection(COLLECTIONS.organisations)
      .findOne({ _id: new ObjectId(o._id) });
    const down = {
      record: () => Promise.reject(new Error('ledger down')),
      forEntity: () => Promise.resolve([]),
      all: () => Promise.resolve([]),
      slot: () => Promise.resolve(null),
      replace: () => Promise.reject(new Error('ledger down')),
    };
    await expect(
      declareWrite(TYPED, () => takeOutUnreferencedOrganisation(mongo.db, o._id, o.version, down)),
    ).rejects.toThrow('ledger down');
    expect(
      await mongo.db.collection(COLLECTIONS.organisations).findOne({ _id: new ObjectId(o._id) }),
    ).toEqual(raw);
  });

  it('recorded first: a delete that fails leaves the organisation, and an entry marked as having removed nothing', async () => {
    const o = await org('Still Here Group');
    const seen: number[] = [];
    // The database, with the delete refused; it notes what the ledger held when it was asked to delete.
    const failing = new Proxy(mongo.db, {
      get: (db, k) =>
        k !== 'collection'
          ? (Reflect.get(db, k) as unknown)
          : (name: string) => {
              const c = db.collection(name);
              if (name === COLLECTIONS.organisations)
                c.deleteOne = async () => {
                  seen.push((await ledger.forEntity('organisation', o._id)).length);
                  throw new Error('delete refused');
                };
              return c;
            },
    });
    await expect(
      declareWrite(TYPED, () => takeOutUnreferencedOrganisation(failing, o._id, o.version)),
    ).rejects.toThrow('delete refused');
    expect(seen).toEqual([2]);
    expect(await orgs.findById(o._id)).toMatchObject({ name: 'Still Here Group', version: 1 });
    expect((await ledger.forEntity('organisation', o._id)).at(-1)).toMatchObject({
      removed: true,
      abandoned: true,
    });
    // No source of anything, and in nobody's way: asked again, it is removed.
    expect(await ledger.forEntity('organisation', o._id, 1)).toHaveLength(1);
    await declareWrite(TYPED, () => takeOutUnreferencedOrganisation(mongo.db, o._id, o.version));
    expect(await orgs.findById(o._id)).toBeNull();
    const last = (await ledger.forEntity('organisation', o._id)).at(-1);
    expect(last).toMatchObject({ removed: true, versionAfter: 2 });
    expect(last?.abandoned).toBeUndefined();
    expect(last?.earlier).toHaveLength(1);
  });
});
