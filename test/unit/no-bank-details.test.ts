import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EventInputSchema, EventPatchSchema } from '../../src/domain/event.schema.js';
import { BINARY_PATH, findBankDetails, ibanChecksumValid } from '../../src/privacy/bank-details.js';

/**
 * M5, a hard rule: bank details are never stored. Not in the event record (the schema refuses them), and not in any
 * file the repository tracks (this scan fails). The examples below are the ISO 13616 documentation IBANs, built at
 * run time so this file does not itself hold one.
 */
const DOC_IBAN_GB = ['GB82', 'WEST', '1234', '5698', '7654', '32'].join('');
const DOC_IBAN_DE = ['DE89', '3704', '0044', '0532', '0130', '00'].join(' ');
const LABELLED_SWIFT = ['SWIFT', ': ABCDPTPL123'].join('');

describe('the detector', () => {
  it('finds an IBAN by its checksum, with or without spaces', () => {
    expect(ibanChecksumValid(DOC_IBAN_GB)).toBe(true);
    expect(findBankDetails(`pay to ${DOC_IBAN_DE} please`)).toEqual([{ kind: 'iban' }]);
  });

  it('does not take an id with a wrong checksum for an IBAN', () => {
    expect(findBankDetails('evt-AVXsKNqpaOBXjTV and GB00WEST12345698765432')).toEqual([]);
  });

  it('finds a labelled value, and not a label alone', () => {
    expect(findBankDetails(LABELLED_SWIFT)).toEqual([{ kind: 'labelled' }]);
    expect(findBankDetails('Name on bank account')).toEqual([]);
  });
});

describe('the event record refuses bank details anywhere', () => {
  const base = { title: 'T', phase: 'planning' as const, coHostOrganisationIds: [], agenda: [] };
  it.each([
    ['notes', { notes: `wire to ${DOC_IBAN_GB}` }],
    ['listing', { listing: { description: `pay ${DOC_IBAN_DE}` } }],
    [
      'outcome',
      { outcome: { attendance: 1, wentWell: 'ok', wentBadly: `refund to ${DOC_IBAN_GB}` } },
    ],
    [
      'a run-of-show note',
      { runOfShow: [{ kind: 'opening' as const, runBy: { name: 'X' }, notes: LABELLED_SWIFT }] },
    ],
  ])('%s', (_where, extra) => {
    expect(EventInputSchema.safeParse({ ...base, ...extra }).success).toBe(false);
    expect(EventPatchSchema.safeParse(extra).success).toBe(false);
  });
});

const BINARY = BINARY_PATH;

describe('no file in the working tree holds a bank detail', () => {
  it('scans every file git tracks AND every untracked file git does not ignore', () => {
    // Untracked files too: a file written and committed after the last run was never scanned before.
    const files = spawnSync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      {
        encoding: 'utf8',
      },
    )
      .stdout.split('\0')
      .filter((f) => f !== '' && !BINARY.test(f));
    expect(files.length).toBeGreaterThan(50);
    const offenders = files.filter((f) => {
      try {
        if (statSync(f).size > 2_000_000) return false;
        return findBankDetails(readFileSync(f, 'utf8')).length > 0;
      } catch {
        return false;
      }
    });
    expect(offenders).toEqual([]);
  });
});

/**
 * History, not only the working tree: a detail committed once is still in every clone after it is deleted. Every blob
 * reachable from any ref is scanned. A hit already in pushed history that the organiser decided NOT to rewrite is
 * listed here by blob id, with the decision; any other hit fails.
 */
const ACCEPTED_HISTORY: Record<string, string> = {};

/** Every blob reachable from any ref, with one path it had, read through ONE `git cat-file --batch` process. */
function historyBlobs(): { sha: string; path: string; text: string }[] {
  const objects = spawnSync('git', ['rev-list', '--all', '--objects'], {
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  }).stdout;
  const paths = new Map<string, string>();
  for (const line of objects.split('\n')) {
    const i = line.indexOf(' ');
    if (i > 0) paths.set(line.slice(0, i), line.slice(i + 1));
  }
  const ids = [...paths.keys()];
  const out = spawnSync('git', ['cat-file', '--batch'], {
    input: ids.join('\n') + '\n',
    maxBuffer: 1 << 30,
  }).stdout;
  const blobs: { sha: string; path: string; text: string }[] = [];
  let at = 0;
  while (at < out.length) {
    const nl = out.indexOf(10, at);
    const [sha = '', type = '', size = '0'] = out.subarray(at, nl).toString('utf8').split(' ');
    const n = Number(size);
    const body = out.subarray(nl + 1, nl + 1 + n);
    at = nl + 1 + n + 1;
    const path = paths.get(sha) ?? '';
    if (type !== 'blob' || BINARY.test(path) || body.includes(0)) continue;
    blobs.push({ sha, path, text: body.toString('utf8') });
  }
  return blobs;
}

describe('no commit in the history holds a bank detail', () => {
  it('scans every blob reachable from any ref; only the accepted ones may match', () => {
    const blobs = historyBlobs();
    expect(blobs.length).toBeGreaterThan(100);
    const hits = blobs.filter((b) => findBankDetails(b.text).length > 0);
    const unaccepted = hits
      .filter((b) => !(b.sha in ACCEPTED_HISTORY))
      .map((b) => `${b.sha} ${b.path}`);
    expect(unaccepted).toEqual([]);
  });

  it('each accepted blob is still found AS A HIT: the scan is not vacuous, and a stale entry is removed', () => {
    const found = new Set(
      historyBlobs()
        .filter((b) => findBankDetails(b.text).length > 0)
        .map((b) => b.sha),
    );
    for (const sha of Object.keys(ACCEPTED_HISTORY)) expect(found.has(sha), sha).toBe(true);
  });
});

describe('what the detector does not see (recorded, so nobody assumes more)', () => {
  const g = ['PT50', '0002', '0123', '1234', '5678', '9015', '4'];
  it('an IBAN as printed (groups of four, or contiguous) is found', () => {
    expect(findBankDetails(g.join(' '))).toHaveLength(1);
    expect(findBankDetails(g.join(''))).toHaveLength(1);
  });
  it('not: lower case, dashes, dots, double spaces, split over lines, or built at run time from parts', () => {
    for (const v of [
      g.join(' ').toLowerCase(),
      g.join('-'),
      g.join('.'),
      g.join('  '),
      `${g.slice(0, 3).join(' ')}\n${g.slice(3).join(' ')}`,
      "['PT50', '0002'].join(' ')",
    ])
      expect(findBankDetails(v)).toEqual([]);
  });
});

describe('the pre-commit hook scans what the commit would hold', () => {
  const HOOK = resolve('scripts/hooks/check-staged-bank-details.mjs');
  const run = (cwd: string) =>
    spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', HOOK], {
      cwd,
      encoding: 'utf8',
    });
  const repo = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'bank-hook-'));
    spawnSync('git', ['init', '-q'], { cwd: dir });
    return dir;
  };

  it('refuses a staged IBAN, naming the file and never the value', () => {
    const dir = repo();
    try {
      writeFileSync(join(dir, 'notes.md'), `pay to ${DOC_IBAN_DE}\n`);
      spawnSync('git', ['add', 'notes.md'], { cwd: dir });
      const r = run(dir);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('notes.md (iban)');
      expect(r.stderr).not.toContain(DOC_IBAN_DE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('checks the STAGED version: a clean working copy does not hide a staged detail', () => {
    const dir = repo();
    try {
      writeFileSync(join(dir, 'a.ts'), `const x = '${LABELLED_SWIFT}';\n`);
      spawnSync('git', ['add', 'a.ts'], { cwd: dir });
      writeFileSync(join(dir, 'a.ts'), 'const x = 1;\n');
      expect(run(dir).status).toBe(1);
      spawnSync('git', ['add', 'a.ts'], { cwd: dir });
      expect(run(dir).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is installed: this repository runs .githooks/pre-commit', () => {
    expect(
      spawnSync('git', ['config', '--get', 'core.hooksPath'], { encoding: 'utf8' }).stdout.trim(),
    ).toBe('.githooks');
    expect(statSync('.githooks/pre-commit').mode & 0o111).not.toBe(0);
  });
});
