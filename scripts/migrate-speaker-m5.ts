import type { Db } from 'mongodb';
import { migrateSpeakersM5 } from '../src/mongo/migrate-speaker-m5.js';
import { MONGO_DB } from '../src/mongo/tokens.js';
import { runCli } from './cli.js';

/**
 * One-off, idempotent: see {@link migrateSpeakersM5}. A dry run unless --write. Run it BEFORE anything else reads
 * speakers: the speaker schema no longer accepts `bio` (now `searchSummary`) or `photoUrl` (removed).
 */
runCli(async (app) => {
  const write = process.argv.includes('--write');
  const db = app.get<Db>(MONGO_DB, { strict: false });
  const r = await migrateSpeakersM5(db.collection('speakers'), { write });
  const verb = write ? '' : 'would be ';
  console.log(`bio -> searchSummary: ${String(r.bioRenamed.length)} speaker(s) ${verb}renamed.`);
  for (const p of r.photoUrlRemoved)
    console.log(`photoUrl ${verb}removed: ${p.name} (${p.id}) held ${p.value}`);
  for (const c of r.conflicts)
    console.log(
      `CONFLICT, left untouched: ${c.name} (${c.id}) has both bio and searchSummary, and they differ`,
    );
  if (!write) console.log('Dry run: nothing was written. Run again with --write.');
  return r.conflicts.length > 0 ? 1 : 0;
});
