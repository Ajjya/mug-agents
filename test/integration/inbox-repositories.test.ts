import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INDEXES, type CollectionName } from '../../src/mongo/indexes.js';
import {
  MongoCandidateThreadsRepository,
  MongoInboundMessagesRepository,
} from '../../src/inbox/repositories.js';
import {
  candidateThreadsContract,
  inboundMessagesContract,
} from '../support/inbox-repository-contract.js';
import { eventMailReaderFor } from '../../src/events/event-mail.js';
import { inboundInput } from '../support/inbox-fixtures.js';
import { openTestMongo, type TestMongo } from '../support/mongo-test.js';

let mongo: TestMongo;
beforeAll(async () => {
  mongo = await openTestMongo();
});
afterAll(async () => {
  await mongo.close();
});

async function fresh(name: CollectionName): Promise<void> {
  await mongo.db
    .collection(name)
    .drop()
    .catch(() => undefined);
  await mongo.db.collection(name).createIndexes(INDEXES[name]);
}

inboundMessagesContract(async () => {
  await fresh('inbound_messages');
  return new MongoInboundMessagesRepository(mongo.db);
});
candidateThreadsContract(async () => {
  await fresh('candidate_threads');
  return new MongoCandidateThreadsRepository(mongo.db);
});

describe('the newest stored message (where a new transport starts, and the stale-mail notice)', () => {
  it('leaves out one dated in the future, and takes the newest of the rest', async () => {
    await fresh('inbound_messages');
    const repo = new MongoInboundMessagesRepository(mongo.db);
    const now = new Date('2026-12-28T12:00:00.000Z');
    expect(await repo.newestReceivedAt(now)).toBeNull();
    for (const [i, receivedAt] of [
      '2026-12-01T10:00:00.000Z',
      '2026-12-23T19:04:25.000Z',
      '2031-01-01T00:00:00.000Z',
    ].entries())
      await repo.insert(
        inboundInput({
          gmailId: `g-${String(i)}`,
          rfcMessageId: `<${String(i)}@x.invalid>`,
          receivedAt,
        }),
      );
    expect(await repo.newestReceivedAt(now)).toBe('2026-12-23T19:04:25.000Z');
    expect(await eventMailReaderFor(mongo.db).newestReceivedAt(now)).toBe(
      '2026-12-23T19:04:25.000Z',
    );
  });
});

describe('MongoInboundMessagesRepository.repairBody (bodyFull)', () => {
  it('stores bodyFull when the document has none, never replaces one, and treats a leading "$" as text', async () => {
    await fresh('inbound_messages');
    const repo = new MongoInboundMessagesRepository(mongo.db);
    const { message } = await repo.insert(
      inboundInput({ bodyText: 'Reply.\n\nOn Mon, X wrote:\n> old' }),
    );
    const fields = { bodyRedacted: 'r', bodySnippet: 's', bodyTruncated: false };
    expect(
      await repo.repairBody(message._id, {
        ...fields,
        bodyText: '$version',
        bodyFull: '$first original',
      }),
    ).toBe(true);
    const raw = () =>
      mongo.db.collection('inbound_messages').findOne({ _id: new ObjectId(message._id) });
    expect(await repo.getRawBody(message._id)).toBe('$version'); // text, not the field
    expect((await raw())?.['bodyFull']).toBe('$first original');
    await repo.repairBody(message._id, { ...fields, bodyText: 'Reply.', bodyFull: 'a later one' });
    const after = await raw();
    expect(after?.['bodyFull']).toBe('$first original'); // the earliest original wins
    expect(after?.['version']).toBe(3);
    expect(
      (await repo.findById(message._id)) as unknown as Record<string, unknown>,
    ).not.toHaveProperty('bodyFull');
  });
});
