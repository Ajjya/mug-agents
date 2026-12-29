import { withUnset } from '../../src/repositories/base.repository.js';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EventInput } from '../../src/domain/event.schema.js';
import { SpeakerSchema } from '../../src/domain/speaker.schema.js';
import { fromStorage } from '../../src/domain/common.js';
import { migrateSpeakersM5 } from '../../src/mongo/migrate-speaker-m5.js';
import { migrateEventsM5 } from '../../src/mongo/migrate-event-m5.js';
import { EventSchema } from '../../src/domain/event.schema.js';
import { MongoEventsRepository } from '../../src/repositories/events.repository.js';
import { openTestMongo, type TestMongo } from '../support/mongo-test.js';
import { asFixture } from '../support/fixture-writes.js';

let mongo: TestMongo;
beforeAll(async () => {
  mongo = await openTestMongo();
});
afterAll(async () => {
  await mongo.close();
});

const id = (): string => new ObjectId().toHexString();

function fullRecord(): EventInput {
  const sp = id();
  return {
    title: 'Sample meetup',
    phase: 'planning',
    date: '2027-03-02T18:00:00.000Z',
    coHostOrganisationIds: [id()],
    venueOrganisationId: id(),
    capacity: {
      value: 60,
      source: { kind: 'mail', messageId: 'm-1', quote: 'The room holds 60 people.' },
    },
    agenda: [],
    aliases: ['Sample meetup March 2027'],
    externalIds: ['evt-SAMPLE0001'],
    city: 'Lisbon',
    startTime: '18:00',
    endTime: '21:30',
    venue: { mode: 'physical', contactId: id(), arrivalTime: '17:00' },
    listing: {
      headline: 'Join us',
      description: 'An evening.\n\nOf talks.',
      outro: 'Line one\nLine two',
      free: true,
      foodProvided: true,
      registrationRestricted: true,
      registrationNotice: 'Only registered people will be allowed to enter.',
      registrationUrl: 'https://lu.ma/sample',
      speakerFormUrl: 'https://forms.invalid/speak',
      communityPageUrl: 'https://www.linkedin.com/company/sample',
    },
    speakers: [
      {
        speakerId: sp,
        affiliation: 'Engineer at Sample',
        language: 'English',
        title: 'Indexes',
        abstract: 'About indexes.',
        aboutTheAuthor: 'Tends collections.',
        durationMinutes: 30,
        photo: {
          path: 'private/events/x/photos/a.jpg',
          addedAt: '2027-01-01T10:00:00.000Z',
          source: 'sent on LinkedIn',
        },
        deck: { path: 'private/events/x/decks/a.pdf', addedAt: '2027-02-28T10:00:00.000Z' },
      },
    ],
    runOfShow: [
      { kind: 'opening', runBy: { contactId: id() } },
      { kind: 'host_talk', presenter: { speakerId: id() }, runBy: { name: 'Ottoline' } },
      { kind: 'speaker', speakerId: sp, runBy: { contactId: id() }, notes: 'intro slide 3' },
    ],
  };
}

describe('the event record round-trips through the repository unchanged', () => {
  it('a full record, with no outcome yet (an empty outcome is a normal state)', async () => {
    const repo = asFixture(new MongoEventsRepository(mongo.db));
    const input = fullRecord();
    const stored = await repo.insert(input);
    const read = await repo.findById(stored._id);
    const { _id: _i, version: _v, createdAt: _c, updatedAt: _u, ...rest } = read ?? ({} as never);
    expect(rest).toEqual(input);
    expect(rest).not.toHaveProperty('outcome');
    // Ids inside the record are stored as ObjectIds, like every other id.
    const raw = await mongo.db.collection('events').findOne({ _id: new ObjectId(stored._id) });
    const rawSpeakers = raw?.['speakers'] as { speakerId: unknown }[];
    const rawRos = raw?.['runOfShow'] as { presenter?: { speakerId: unknown } }[];
    expect(rawSpeakers[0]?.speakerId).toBeInstanceOf(ObjectId);
    expect(rawRos[1]?.presenter?.speakerId).toBeInstanceOf(ObjectId);
  });

  it('a record stored before M5 (none of the new fields) still reads', async () => {
    const repo = asFixture(new MongoEventsRepository(mongo.db));
    const old = await repo.insert({
      title: 'Old',
      phase: 'done',
      coHostOrganisationIds: [],
      agenda: [],
    });
    expect(await repo.findById(old._id)).toMatchObject({ title: 'Old' });
  });

  it('M8: a field taken off ($unset), recorded in the ledger with its before and no after', async () => {
    const repo = asFixture(new MongoEventsRepository(mongo.db));
    const venueId = id();
    const e = await repo.insert({
      title: 'Venue goes',
      phase: 'planning',
      coHostOrganisationIds: [],
      agenda: [],
      venueOrganisationId: venueId,
      venue: { mode: 'physical', arrivalTime: '18:00' },
      capacity: { value: 50 },
    });
    const after = await repo.updateWithRetry(e._id, () =>
      withUnset({ venue: { mode: 'tbc' as const } }, ['venueOrganisationId', 'capacity']),
    );
    expect(after).not.toHaveProperty('venueOrganisationId');
    expect(after).not.toHaveProperty('capacity');
    expect(after?.venue).toEqual({ mode: 'tbc' });
    const raw = await mongo.db.collection('events').findOne({ _id: new ObjectId(e._id) });
    expect(raw).not.toHaveProperty('venueOrganisationId');
    const entry = (await repo.ledger.forEntity('event', e._id)).at(-1);
    expect(entry?.changes.find((c) => c.path === 'venueOrganisationId')).toMatchObject({
      before: venueId,
    });
    expect(entry?.changes.find((c) => c.path === 'venueOrganisationId')).not.toHaveProperty(
      'after',
    );
    // A patch that only takes a field off is a patch.
    const only = await repo.updateWithRetry(e._id, () => withUnset({}, ['venue']));
    expect(only).not.toHaveProperty('venue');
  });

  it('an outcome written after the event reads back as written', async () => {
    const repo = asFixture(new MongoEventsRepository(mongo.db));
    const e = await repo.insert(fullRecord());
    const outcome = { attendance: 42, wentWell: 'the quiz', wentBadly: '' };
    await repo.updateWithRetry(e._id, () => ({ outcome }));
    expect((await repo.findById(e._id))?.outcome).toEqual(outcome);
  });

  it('expense lines, with the receipt lines they cover, read back exactly as printed', async () => {
    const repo = asFixture(new MongoEventsRepository(mongo.db));
    const e = await repo.insert(fullRecord());
    const expenses = [
      {
        date: '2027-03-02',
        merchant: 'Sample Supermercado S.A.',
        description: 'Alcohol (not reimbursable)',
        category: 'food_beverage' as const,
        currency: 'EUR',
        amountCents: 2990,
        reimbursable: false,
        reasons: ['Alcohol is not reimbursable'],
        receipt: {
          path: 'private/events/x/receipts/r.pdf',
          lines: [
            { text: 'CERV C/ALC SAMPLE 30X25CL', printed: '29,90', kind: 'item' as const },
            { text: 'Desconto/Poupanca', printed: '26,08', kind: 'discount' as const },
          ],
          printedTotal: '128,45',
          read: 'text_layer' as const,
        },
      },
    ];
    await repo.updateWithRetry(e._id, () => ({ expenses }));
    expect((await repo.findById(e._id))?.expenses).toEqual(expenses);
  });
});

describe('speaker migration M5: bio -> searchSummary, photoUrl removed', () => {
  it('dry run writes nothing; --write renames, removes, and reports a conflict without touching it', async () => {
    const col = mongo.db.collection('speakers_m5');
    const base = {
      emails: [],
      handles: {},
      topics: [],
      links: {},
      perEvent: [],
      version: 1,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    };
    await col.insertMany([
      { ...base, name: 'Has Bio', bio: 'Search summary text.' },
      { ...base, name: 'Has Photo', photoUrl: 'https://photos.invalid/x.jpg' },
      { ...base, name: 'Both Differ', bio: 'old', searchSummary: 'new' },
    ]);
    const dry = await migrateSpeakersM5(col, { write: false });
    expect(dry.bioRenamed.map((b) => b.name)).toEqual(['Has Bio']);
    expect(dry.photoUrlRemoved.map((p) => p.name)).toEqual(['Has Photo']);
    expect(dry.conflicts.map((c) => c.name)).toEqual(['Both Differ']);
    expect(await col.countDocuments({ bio: { $exists: true } })).toBe(2);

    await migrateSpeakersM5(col, { write: true });
    const docs = await col.find({}).sort({ name: 1 }).toArray();
    const byName = Object.fromEntries(docs.map((d) => [d['name'] as string, d]));
    expect(byName['Has Bio']?.['searchSummary']).toBe('Search summary text.');
    expect(byName['Has Bio']).not.toHaveProperty('bio');
    expect(byName['Has Bio']?.['version']).toBe(2);
    expect(byName['Has Photo']).not.toHaveProperty('photoUrl');
    expect(byName['Both Differ']?.['bio']).toBe('old'); // left untouched
    // The migrated documents are valid speakers again.
    expect(fromStorage(SpeakerSchema, byName['Has Bio']).success).toBe(true);
    expect(fromStorage(SpeakerSchema, byName['Has Photo']).success).toBe(true);

    const again = await migrateSpeakersM5(col, { write: true });
    expect(again.bioRenamed.map((b) => b.name)).toEqual([]); // idempotent, apart from the reported conflict
  });
});

describe('event migration M5: a bare-number capacity is wrapped, with no source', () => {
  it('dry run writes nothing; --write wraps it and the record is valid again; idempotent', async () => {
    const col = mongo.db.collection('events_m5');
    await col.insertOne({
      title: 'Old capacity',
      phase: 'planning',
      coHostOrganisationIds: [],
      agenda: [],
      capacity: 60,
      version: 1,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    });
    const dry = await migrateEventsM5(col, { write: false });
    expect(dry.capacityWrapped.map((c) => c.value)).toEqual([60]);
    expect((await col.findOne({}))?.['capacity']).toBe(60);
    await migrateEventsM5(col, { write: true });
    const doc = await col.findOne({});
    expect(doc?.['capacity']).toEqual({ value: 60 }); // no source: nothing says where it came from
    expect(fromStorage(EventSchema, doc).success).toBe(true);
    expect((await migrateEventsM5(col, { write: true })).capacityWrapped).toEqual([]);
  });
});
