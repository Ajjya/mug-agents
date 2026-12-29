import { MongoClient } from 'mongodb';
import { loadConfig } from '../config/config.module.js';
import { MongoSpeakersRepository } from '../repositories/speakers.repository.js';
import { formatSenderStaleness, loadGolden, senderStaleness } from './golden.js';
import { MongoContactsRepository, MongoInboundMessagesRepository } from './repositories.js';
import { parseSenderList } from './rules.js';

/**
 * The staleness warning against the real database, for check-golden and the eval, which otherwise need none.
 * Read-only. A database that cannot be reached is SAID, never passed over: silence would read as "current".
 * A set with no real file (the committed sample) has nothing to compare and connects to nothing.
 */
export async function senderStalenessLines(dir: string): Promise<string[]> {
  if (!loadGolden(dir).some((g) => g.golden.source === 'real')) return [];
  let client: MongoClient | undefined;
  try {
    const config = loadConfig();
    client = new MongoClient(config.MONGODB_URI, { serverSelectionTimeoutMS: 5_000 });
    await client.connect();
    const db = client.db(config.MONGODB_DB);
    const staleness = await senderStaleness(dir, {
      inbound: new MongoInboundMessagesRepository(db),
      speakers: new MongoSpeakersRepository(db),
      contacts: new MongoContactsRepository(db),
      documentShareSenders: parseSenderList(config.INBOX_DOCUMENT_SHARE_SENDERS),
      relaySenders: parseSenderList(config.INBOX_RELAY_SENDERS),
    });
    return formatSenderStaleness(dir, staleness);
  } catch (err) {
    const why = err instanceof Error ? (err.message.split('\n')[0] ?? err.name) : 'unknown error';
    return [`WARNING sender facts NOT CHECKED against the contacts collection: ${why}`];
  } finally {
    await client?.close();
  }
}
