import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EventAdmin } from '../../src/events/event-admin.js';
import { COLLECTIONS } from '../../src/mongo/indexes.js';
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
    const admin = new EventAdmin(new MongoEventsRepository(mongo.db));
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
      new EventAdmin(new MongoEventsRepository(mongo.db)).create({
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
    };
    await expect(
      declareWrite(TYPED, () => takeOutUnreferencedOrganisation(mongo.db, o._id, o.version, down)),
    ).rejects.toThrow('ledger down');
    expect(
      await mongo.db.collection(COLLECTIONS.organisations).findOne({ _id: new ObjectId(o._id) }),
    ).toEqual(raw);
  });
});
