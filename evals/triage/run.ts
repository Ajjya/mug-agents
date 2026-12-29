import 'reflect-metadata';
import { fileURLToPath } from 'node:url';
import { ConfigError } from '../../src/config/env.schema.js';
import { senderStalenessLines } from '../../src/inbox/golden-sources.js';
import { runTriageEval } from './eval.js';

/** npm run eval:triage -- [<golden dir>] [--models <ref,...>] [--runs N] [--out <file>] [--allow-unignored]. See eval.ts. */
runTriageEval(process.argv.slice(2), {
  staleness: senderStalenessLines,
  log: (l) => {
    console.log(l);
  },
  error: (l) => {
    console.error(l);
  },
  // dist-scripts/evals/triage/run.js -> the repo's evals/triage
  reportDir: fileURLToPath(new URL('../../../evals/triage/', import.meta.url)),
  // ... and a report on a real set under the one private root, the tree mirrored.
  privateReportDir: fileURLToPath(new URL('../../../private/evals/triage/', import.meta.url)),
}).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(
      err instanceof ConfigError ? err.message : err instanceof Error ? err.message : err,
    );
    process.exitCode = 1;
  },
);
