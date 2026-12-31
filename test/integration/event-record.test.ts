import { withUnset } from '../../src/repositories/base.repository.js';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EventInput } from '../../src/domain/event.schema.js';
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
        amountCents: 2690,
        reimbursable: false,
        reasons: ['Alcohol is not reimbursable'],
        receipt: {
          path: 'private/events/x/receipts/r.pdf',
          lines: [
            { text: 'CERVEJA C/ALC SAMPLE 24X20CL', printed: '26,90', kind: 'item' as const },
            { text: 'Desconto/Poupanca', printed: '22,15', kind: 'discount' as const },
          ],
          printedTotal: '104,35',
          read: 'text_layer' as const,
        },
      },
    ];
    await repo.updateWithRetry(e._id, () => ({ expenses }));
    expect((await repo.findById(e._id))?.expenses).toEqual(expenses);
  });
});
