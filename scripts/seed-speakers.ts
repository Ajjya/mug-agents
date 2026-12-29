import { parseArgs } from 'node:util';
import { NotGitIgnoredError } from '../src/privacy/git-ignored.js';
import {
  SPEAKERS_REPOSITORY,
  type SpeakersRepository,
} from '../src/repositories/speakers.repository.js';
import { CorpusError } from '../src/retrieval/corpus.js';
import { seedSpeakers } from '../src/retrieval/seed-speakers.js';
import { runCli } from './cli.js';

/**
 * npm run seed-speakers -- [--corpus <dir>] [--allow-unignored]
 * Addresses in the seed file are SEEDED (you know them). The file must be git-ignored when it holds any.
 * A seeded address that another speaker already has is a conflict: printed, applied to neither, exit 1.
 */
const { values } = parseArgs({
  options: {
    corpus: { type: 'string', default: 'corpus/sample' },
    'allow-unignored': { type: 'boolean' },
  },
});

runCli(
  async (app) => {
    const r = await seedSpeakers(
      values.corpus,
      app.get<SpeakersRepository>(SPEAKERS_REPOSITORY, { strict: false }),
      values['allow-unignored'] ? { guard: { allowUnignored: true } } : {},
    );
    console.log(
      `Seeded speakers from ${values.corpus}: ${String(r.created.length)} created, ${String(r.updated.length)} updated, ${String(r.unchanged.length)} unchanged.`,
    );
    console.log(
      `Addresses: ${String(r.addressesSeeded.length)} seeded, ${String(r.addressesWithdrawn.length)} withdrawn, ${String(r.conflicts.length)} in conflict.`,
    );
    for (const line of r.addressesSeeded) console.log(`  seeded     ${line}`);
    for (const line of r.addressesWithdrawn) console.log(`  withdrawn  ${line}`);
    if (r.conflicts.length > 0) {
      console.error('\nCONFLICTS (nothing was changed for these addresses):');
      for (const line of r.conflicts) console.error(`  ${line}`);
      return 1;
    }
    if (r.addressesSeeded.length > 0) {
      console.log('Next: npm run inbox -- relink --dry-run (what the new addresses would link).');
    }
    return 0;
  },
  (err) =>
    err instanceof CorpusError || err instanceof NotGitIgnoredError
      ? (console.error(err.message), 2)
      : undefined,
);
