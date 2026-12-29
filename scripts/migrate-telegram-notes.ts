import type { Db } from 'mongodb';
import { ledgerM6Writes, migrateTelegramNotes } from '../src/mongo/migrate-telegram-notes.js';
import { MONGO_DB } from '../src/mongo/tokens.js';
import { runCli } from './cli.js';

/** One-off, idempotent: see {@link migrateTelegramNotes}. A dry run unless --write. Run it before the M7 bot. */
runCli(async (app) => {
  const write = process.argv.includes('--write');
  const db = app.get<Db>(MONGO_DB, { strict: false });
  const r = await migrateTelegramNotes(db, { write });
  const by = new Map<string, number>();
  for (const m of r.migrated) by.set(m.state, (by.get(m.state) ?? 0) + 1);
  console.log(
    `${String(r.migrated.length)} note(s) ${write ? 'copied' : 'would be copied'} into proposals${r.migrated.length > 0 ? ` (${[...by].map(([s, n]) => `${String(n)} ${s}`).join(', ')})` : ''}; ${String(r.skipped)} already there.`,
  );
  const l = await ledgerM6Writes(db, { write });
  for (const x of l.recorded)
    console.log(
      `Note ${x.noteId}: ${write ? 'recorded' : 'would record'} in the ledger for event ${x.eventId} v${String(x.versionAfter)}: ${x.paths.join(', ')}`,
    );
  for (const x of l.skipped) console.log(`Note ${x.noteId}: not recorded: ${x.why}`);
  if (!write) console.log('Dry run: nothing was written. Run again with --write.');
  return 0;
});
