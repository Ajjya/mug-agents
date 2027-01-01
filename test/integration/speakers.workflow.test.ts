import { afterAll, beforeAll } from 'vitest';
import { INDEXES, type CollectionName } from '../../src/mongo/indexes.js';
import { MongoEventsRepository } from '../../src/repositories/events.repository.js';
import { MongoMessagesRepository } from '../../src/repositories/messages.repository.js';
import { MongoSpeakersRepository } from '../../src/repositories/speakers.repository.js';
import { openTestMongo, type TestMongo } from '../support/mongo-test.js';
import { speakersWorkflowSuite } from '../support/speakers-workflow-suite.js';
import { asFixture } from '../support/fixture-writes.js';

let mongo: TestMongo;
beforeAll(async () => {
  mongo = await openTestMongo();
});
afterAll(async () => {
  await mongo.close();
});

const USED: CollectionName[] = ['events', 'speakers', 'messages'];

// The same scenarios as test/unit/speakers.workflow.test.ts, on MongoDB (unique indexes included).
speakersWorkflowSuite('MongoDB', async () => {
  for (const name of USED) {
    await mongo.db
      .collection(name)
      .drop()
      .catch(() => undefined);
    await mongo.db.collection(name).createIndexes(INDEXES[name]);
  }
  return {
    events: asFixture(new MongoEventsRepository(mongo.db)),
    speakers: asFixture(new MongoSpeakersRepository(mongo.db)),
    messages: new MongoMessagesRepository(mongo.db),
  };
});
