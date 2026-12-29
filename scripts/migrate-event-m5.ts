import type { Db } from 'mongodb';
import { migrateEventsM5 } from '../src/mongo/migrate-event-m5.js';
import { MONGO_DB } from '../src/mongo/tokens.js';
import { runCli } from './cli.js';

/**
 * One-off, idempotent: see {@link migrateEventsM5}. A dry run unless --write. Run it BEFORE anything else reads
 * events: the event schema no longer accepts a bare-number capacity.
 */
runCli(async (app) => {
  const write = process.argv.includes('--write');
  const db = app.get<Db>(MONGO_DB, { strict: false });
  const r = await migrateEventsM5(db.collection('events'), { write });
  for (const c of r.capacityWrapped)
    console.log(
      `capacity ${String(c.value)} on "${c.title}" (${c.id}) ${write ? 'is now' : 'would become'} { value: ${String(c.value)} }, with NO source`,
    );
  if (r.capacityWrapped.length === 0) console.log('No bare-number capacity left.');
  if (!write) console.log('Dry run: nothing was written. Run again with --write.');
  return 0;
});
