import 'reflect-metadata';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig } from '../../src/config/config.module.js';
import { formatModelRef } from '../../src/config/env.schema.js';
import { extractNote } from '../../src/events/speaker-intake.js';
import { buildProviders, buildStructuredCall } from '../../src/llm/llm.module.js';
import { AppLogger } from '../../src/logging/logger.module.js';
import { type NoteCase, type NoteResult, outcome, passed, renderNotes, wordsOf } from './eval.js';
import { checkWhole, givenOf, renderWhole, type WholeCase, type WholeResult } from './whole.js';

/** npm run eval:notes -- [--model] [--report]. The code alone, or with the app's own model reading the note first. */

// dist-scripts/evals/notes/run.js -> the repo's evals/notes
const root = new URL('../../../evals/notes/', import.meta.url);

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: { model: { type: 'boolean' }, report: { type: 'boolean' } },
  });
  const cases = JSON.parse(readFileSync(new URL('cases.json', root), 'utf8')) as NoteCase[];
  const code: NoteResult[] = cases.map((c) => ({ c, got: outcome(c, wordsOf(c)) }));
  const out = renderNotes('The code, given the words', code);
  const notes = JSON.parse(readFileSync(new URL('whole.json', root), 'utf8')) as WholeCase[];
  const whole = notes.map((c) => checkWhole(c, givenOf(c)));
  out.push(...renderWhole('Whole notes, the code given the words', whole));
  let bad = code.some((r) => !passed(r)) || whole.some((r) => r.wrong.length > 0);
  if (values.model) {
    const config = loadConfig();
    const call = buildStructuredCall(config, buildProviders(config), new AppLogger(config));
    const read = async (c: NoteCase): Promise<NoteResult> => {
      try {
        return { c, got: outcome(c, (await extractNote(call, c.note ?? '')).value) };
      } catch (err) {
        return { c, got: `an error: ${err instanceof Error ? err.message : 'unknown'}` };
      }
    };
    const results = await Promise.all(cases.filter((c) => c.note !== undefined).map(read));
    bad ||= results.some((r) => !passed(r));
    const models = config.LLM_MODEL_LADDER.map(formatModelRef).join(', then ');
    out.push(...renderNotes(`The whole path, ${models}`, results));
    const readWhole = async (c: WholeCase): Promise<WholeResult> => {
      try {
        return checkWhole(c, (await extractNote(call, c.note)).value);
      } catch (err) {
        return { c, wrong: [`an error: ${err instanceof Error ? err.message : 'unknown'}`] };
      }
    };
    const read2 = await Promise.all(notes.filter((c) => !c.missed).map(readWhole));
    bad ||= read2.some((r) => r.wrong.length > 0);
    out.push(...renderWhole(`Whole notes, the whole path, ${models}`, read2));
  }
  console.log(out.join('\n'));
  if (values.report) {
    const day = new Date().toISOString().slice(0, 10);
    const file = fileURLToPath(new URL(`report-${day}.md`, root));
    writeFileSync(file, [`# How typed notes are read, ${day}`, '', ...out].join('\n'));
    console.log(`Report: ${file}`);
  }
  return bad ? 1 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  },
);
