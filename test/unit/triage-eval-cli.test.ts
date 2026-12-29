import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SAMPLE_DIR, runTriageEval, setName } from '../../evals/triage/eval.js';
import { baselines, renderReport } from '../../src/inbox/triage.metrics.js';
import { loadGolden } from '../../src/inbox/golden.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'triage-eval-'));
const io = (reportDir: string) => {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      log: (l: string) => out.push(l),
      error: (l: string) => err.push(l),
      reportDir,
      privateReportDir: reportDir,
    },
  };
};

describe('eval:triage: one set, the one given; refused when not verified', () => {
  it('a directory holding an unverified field is REFUSED: non-zero exit, the check-golden list, no report written', async () => {
    const set = tmp();
    cpSync(SAMPLE_DIR, set, { recursive: true });
    const first =
      readdirSync(set)
        .filter((f) => f.endsWith('.json'))
        .sort()[0] ?? '';
    const file = JSON.parse(readFileSync(join(set, first), 'utf8')) as {
      expected: { materials: { status: string } };
    };
    file.expected.materials.status = 'unverified';
    writeFileSync(join(set, first), JSON.stringify(file));
    const reports = tmp();
    const r = io(reports);
    const code = await runTriageEval([set], r.io);
    expect(code).not.toBe(0);
    expect(readdirSync(reports)).toEqual([]); // no report
    expect(r.err).toContain(`  unverified  ${first}: materials`); // the same line check-golden prints
    expect(r.err.join('\n')).toMatch(/REFUSED: .* not evaluable/);
    expect(r.out).toEqual([]); // no model ran
  });

  it('a directory that does not exist is refused; no other set is used in its place', async () => {
    const reports = tmp();
    const r = io(reports);
    expect(await runTriageEval([join(tmp(), 'nope')], r.io)).toBe(2);
    expect(r.err.join('\n')).toMatch(/No golden directory at .*nope.*no other set is used/);
    expect(readdirSync(reports)).toEqual([]);
  });

  it('takes the directory as a positional argument, one at most', async () => {
    const r = io(tmp());
    expect(await runTriageEval(['a', 'b'], r.io)).toBe(2);
    expect(r.err.join('\n')).toMatch(/One golden directory at a time/);
  });

  it('a report on a REAL set to a place git does not ignore is refused before any model is called, and nothing is written', async () => {
    const set = tmp();
    cpSync(SAMPLE_DIR, set, { recursive: true });
    for (const f of readdirSync(set).filter((n) => n.endsWith('.json'))) {
      const file = JSON.parse(readFileSync(join(set, f), 'utf8')) as { source: string };
      file.source = 'real';
      writeFileSync(join(set, f), JSON.stringify(file));
    }
    const reports = tmp(); // a plain temp folder: in no git repository, so nothing can be checked
    const r = io(reports);
    const code = await runTriageEval([set, '--models', 'ollama:must-not-run'], r.io);
    expect(code).toBe(2);
    expect(readdirSync(reports)).toEqual([]);
    expect(r.err.join('\n')).toMatch(/not inside a git repository/);
    expect(r.err.join('\n')).toMatch(/No model was called and no report was written/);
  });

  it('a report is named after its set, so the sample and a real set never overwrite each other', () => {
    expect(setName('corpus/sample/inbox-golden')).toBe('sample');
    expect(setName('private/corpus/inbox-golden/')).toBe('private');
    expect(setName('corpus/elsewhere/inbox-golden')).toBe('elsewhere');
    expect(setName('/tmp/My Set')).toBe('tmp-my-set');
  });
});

describe('the report header says what was measured and what each number must beat', () => {
  it('directory, file count, and a majority baseline for every field, before anything else', () => {
    const golden = loadGolden(SAMPLE_DIR).map((g) => g.golden);
    const report = renderReport({
      date: '2026-12-01',
      dir: SAMPLE_DIR,
      source: 'fictional',
      seededBy: ['hand'],
      baselines: baselines(golden),
      scores: [],
    });
    const head = report.split('\n').slice(0, 6).join('\n');
    expect(head).toContain(`\`${SAMPLE_DIR}\` (fictional), **${String(golden.length)} files**`);
    for (const f of ['intent', 'sentiment_decision', 'materials', 'needs_human'])
      expect(head).toMatch(new RegExp(`${f} \\d+% \\(`));
    expect(head).toMatch(/needs_human \d+% \(always `(true|false)`\)/);
  });
});

describe('where a report goes is decided by the set, not by its name', () => {
  it('a real set reports into privateReportDir, the fictional sample into reportDir (refusal shows the path)', async () => {
    const set = tmp();
    cpSync(SAMPLE_DIR, set, { recursive: true });
    for (const f of readdirSync(set).filter((n) => n.endsWith('.json'))) {
      const file = JSON.parse(readFileSync(join(set, f), 'utf8')) as { source: string };
      file.source = 'real';
      writeFileSync(join(set, f), JSON.stringify(file));
    }
    const sampleDir = tmp();
    const privateDir = tmp();
    const err: string[] = [];
    const code = await runTriageEval([set, '--models', 'ollama:must-not-run'], {
      log: () => undefined,
      error: (l: string) => err.push(l),
      reportDir: sampleDir,
      privateReportDir: privateDir,
    });
    // Both temp folders are outside any git repository, so the guard refuses; it names the PRIVATE path.
    expect(code).toBe(2);
    expect(err.join('\n')).toContain(privateDir);
    expect(err.join('\n')).not.toContain(sampleDir);
  });
});
