import { existsSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '../../src/config/config.module.js';
import { type ModelRef, formatModelRef, parseModelRef } from '../../src/config/env.schema.js';
import {
  GoldenNotVerifiedError,
  assertEvaluable,
  checkGolden,
  formatGoldenCheck,
  loadGolden,
} from '../../src/inbox/golden.js';
import { WouldOverwriteError, assertNotOverwriting } from '../../src/privacy/no-overwrite.js';
import { NotGitIgnoredError, assertGitIgnored } from '../../src/privacy/git-ignored.js';
import { runGoldenCase } from '../../src/inbox/eval-case.js';
import {
  type CaseResult,
  SCORED_FIELDS,
  answerOf,
  baselines,
  expectedOf,
  movedMessages,
  renderReport,
  representativeRun,
  scoreModel,
  spreadOf,
} from '../../src/inbox/triage.metrics.js';
import { PROMPT_RULES_SOURCE } from '../../src/inbox/triage.js';
import { ProviderUnavailableError } from '../../src/llm/errors.js';
import { buildProviders, buildStructuredCall } from '../../src/llm/llm.module.js';
import { samplingSent } from '../../src/llm/ollama.provider.js';
import { AppLogger } from '../../src/logging/logger.module.js';

/**
 * npm run eval:triage -- [<golden dir>] [--models <ref,...>] [--runs N] [--out <file>] [--allow-unignored] [--overwrite]
 *
 * --runs N evaluates the same set N times (default 1) and reports, per field, minimum / median / maximum and the
 * spread: the smallest difference this set can show. Every run's per-message answers go to <report>.answers.json.
 *
 * Triage over ONE golden set, the directory given (default: the committed fictional sample), one column per model,
 * with escalation DISABLED: each model runs alone on a one-rung ladder, so the numbers are that model's, not the
 * ladder's. Production's `classify()` runs first, on the sender facts the golden file carries, and the model is
 * called only for what classify leaves open; the prompt and the redaction are production's.
 *
 * The set is checked first, exactly as `inbox check-golden` checks it: a set with an unverified field (the model
 * grading itself) or an invalid file is REFUSED with the same per-file list, a non-zero exit and no report. There is
 * no fallback: a directory that is missing or refused is never replaced by another set.
 */
export const SAMPLE_DIR = 'corpus/sample/inbox-golden';

export interface EvalIo {
  log(line: string): void;
  error(line: string): void;
  /** Where reports on the fictional sample are written (evals/triage in the repo, tracked). */
  reportDir: string;
  /**
   * Where reports on a REAL set are written (private/evals/triage: the tree mirrored under the one private root).
   * Still checked by the guard before anything runs.
   */
  privateReportDir: string;
  now?: Date;
  /** Warnings that the set's frozen sender facts differ from the contacts today. */
  staleness?: (dir: string) => Promise<string[]>;
}

/**
 * The set's name in a report's file name: `corpus/<name>/inbox-golden` -> `<name>`, and the real set
 * `private/corpus/inbox-golden` -> `private` (so its reports keep one name series); else the path as a slug.
 * Only a name: where a report goes (and whether it is private) is decided by the set's content, never by this.
 */
export function setName(dir: string): string {
  const parts = dir.replace(/\\/g, '/').replace(/\/+$/, '').split('/');
  const n = parts.length;
  const conventional =
    n >= 2 && parts[n - 1] === 'inbox-golden'
      ? n >= 3 && parts[n - 2] === 'corpus' && parts[n - 3] === 'private'
        ? 'private'
        : parts[n - 2]
      : undefined;
  const raw = conventional ?? parts.filter((p) => p !== '' && p !== '.').join('-');
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'set'
  );
}

export async function runTriageEval(argv: readonly string[], io: EvalIo): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        models: { type: 'string' },
        out: { type: 'string' },
        runs: { type: 'string' },
        'allow-unignored': { type: 'boolean' },
        overwrite: { type: 'boolean' },
      },
    });
  } catch (err) {
    io.error(err instanceof Error ? err.message : String(err));
    return 2;
  }
  const { values, positionals } = parsed;
  if (positionals.length > 1) {
    io.error(
      `One golden directory at a time; got ${String(positionals.length)}: ${positionals.join(', ')}`,
    );
    return 2;
  }
  const runCount = values.runs === undefined ? 1 : Number(values.runs);
  if (!Number.isInteger(runCount) || runCount < 1 || runCount > 50) {
    io.error(`--runs must be a whole number from 1 to 50; got ${values.runs ?? ''}`);
    return 2;
  }
  const dir = positionals[0] ?? SAMPLE_DIR;
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    io.error(
      `No golden directory at ${dir}. Nothing evaluated; no other set is used in its place.`,
    );
    return 2;
  }

  // The gate, on the directory chosen and no other: the same check and the same list as `inbox check-golden`.
  try {
    assertEvaluable(checkGolden(dir));
  } catch (err) {
    if (!(err instanceof GoldenNotVerifiedError)) throw err;
    for (const line of formatGoldenCheck(dir, err.check)) io.error(line);
    io.error(`\nREFUSED: ${dir} is not evaluable. No model was called and no report was written.`);
    return 2;
  }

  const golden = loadGolden(dir).map((g) => g.golden);
  const source = golden.every((g) => g.source === 'fictional') ? 'fictional' : 'real';

  // Named after the set as well as the date, so a sample report and a report on a real set never collide. A report
  // that exists is never overwritten (a re-run, or a reviewer's, must not replace it): the next free name is used.
  const date = (io.now ?? new Date()).toISOString().slice(0, 10);
  // A report on a real set goes under the private root; one on the fictional sample stays beside this file.
  const base = join(
    source === 'real' ? io.privateReportDir : io.reportDir,
    `report-${date}-${setName(dir)}`,
  );
  let out = values.out ?? `${base}.md`;
  for (let n = 2; !values.out && existsSync(out); n++) out = `${base}-${String(n)}.md`;
  const answersOut = out.replace(/\.md$/, '') + '.answers.json';
  // A report on a real set names real senders' facts: it goes only where git ignores it. Checked before the
  // configuration is read or any model is called, so a refusal costs nothing and writes nothing.
  if (source === 'real') {
    try {
      for (const path of [out, answersOut]) {
        assertGitIgnored(path, {
          ...(values['allow-unignored'] ? { allowUnignored: true } : {}),
          warn: (line) => {
            io.error(line);
          },
        });
        // An explicit --out names a file that may exist: it is not replaced without --overwrite.
        assertNotOverwriting(path, {
          overwrite: values.overwrite === true,
          warn: (line) => {
            io.error(line);
          },
        });
      }
    } catch (err) {
      if (!(err instanceof NotGitIgnoredError) && !(err instanceof WouldOverwriteError)) throw err;
      io.error(err.message);
      io.error('No model was called and no report was written.');
      return 2;
    }
  }
  const config = loadConfig();
  const refs: ModelRef[] = [];
  for (const raw of (values.models ?? config.TRIAGE_START_MODEL)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const ref = parseModelRef(raw);
    if (typeof ref === 'string') {
      io.error(`--models: ${ref}`);
      return 2;
    }
    refs.push(ref);
  }

  const senderFacts = (await io.staleness?.(dir)) ?? [];
  for (const line of senderFacts) io.log(line);

  const logger = new AppLogger(config);
  const providers = buildProviders(config);
  const scores = [];
  const runInfo: NonNullable<Parameters<typeof renderReport>[0]['runs']> = [];
  /** Every run's per-message answers, per model: written next to the report, ids and labels only, no text. */
  const answers: Record<string, Record<string, string>[][]> = {};
  for (const ref of refs) {
    const label = formatModelRef(ref);
    const call = buildStructuredCall(config, providers, logger, [ref]); // a ladder of ONE: no escalation
    const runs: CaseResult[][] = [];
    for (let run = 1; run <= runCount; run++) {
      const cases: CaseResult[] = [];
      for (const g of golden) {
        try {
          cases.push(await runGoldenCase(g, call, config.TRIAGE_MAX_CHARS));
        } catch (err) {
          if (err instanceof ProviderUnavailableError) {
            io.error(`PROVIDER FAILURE (not a model failure) on ${label}: ${err.message}`);
            return 3;
          }
          throw err;
        }
      }
      runs.push(cases);
      io.log(
        `${label}${runCount > 1 ? ` run ${String(run)}/${String(runCount)}` : ''}: ${String(cases.filter((c) => c.output).length)}/${String(cases.length)} answered`,
      );
    }
    const shown = representativeRun(runs);
    scores.push({ model: label, score: scoreModel(runs[shown] ?? []) });
    answers[label] = runs.map((cases) =>
      cases.map((c) => ({
        id: c.id,
        decidedBy: c.decidedBy ?? 'model',
        ...Object.fromEntries(SCORED_FIELDS.map((f) => [f, answerOf(c, f)])),
      })),
    );
    if (runCount > 1)
      runInfo.push({
        model: label,
        n: runCount,
        shown: shown + 1,
        spread: spreadOf(runs),
        moved: movedMessages(runs),
      });
  }

  const report = renderReport({
    date,
    dir,
    source,
    seededBy: [...new Set(golden.map((g) => g.seededBy))],
    baselines: baselines(golden),
    scores,
    rulesSource: PROMPT_RULES_SOURCE,
    sampling: samplingSent(),
    ...(senderFacts.length > 0 ? { senderFacts } : {}),
    ...(runInfo.length > 0 ? { runs: runInfo } : {}),
  });
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, report);
  // Every run's answer per message and field, so a disagreement between runs can be traced. No message text.
  await writeFile(
    answersOut,
    `${JSON.stringify({ dir, runs: runCount, labels: golden.map((g) => ({ id: g.id, ...Object.fromEntries(SCORED_FIELDS.map((f) => [f, expectedOf({ id: g.id, expected: g.expected } as CaseResult, f)])) })), answers }, null, 2)}\n`,
  );
  io.log(`\n${report}\nWritten to ${out}\nPer-message answers: ${answersOut}`);
  return 0;
}
