import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PRIVATE_ROOTS, underPrivateRoot } from '../../src/privacy/private-roots.js';

/**
 * The CONTROL for real mail data in the repository. `.gitignore` is the mechanism; this says whether the
 * mechanism is still there. It fails when git tracks a path that holds real data, and when `.gitignore` would
 * no longer ignore such a path. It never skips: without git it cannot check, and that is a failure too.
 *
 * Real data lives in ONE place, the PRIVATE_ROOTS (src/privacy/private-roots.ts: `private/`, the repository's tree
 * mirrored inside it), plus .env files (secrets) other than .env.example. A place, never a file name: nothing
 * outside the root is real data because of what it is called.
 */

export function holdsRealData(path: string): boolean {
  const name = path.split('/').at(-1) ?? '';
  if (underPrivateRoot(path)) return true;
  if (name.startsWith('.env') && name !== '.env.example') return true;
  return false;
}

/** The old way to mark a real-data report: by its NAME, in a tracked directory. */
const OLD_PRIVATE_REPORT_NAME = /^report-.*-private/;
const NOT_SCANNED = new Set(['.git', 'node_modules', 'private', 'coverage']);

/** Every file in the working tree (tracked, untracked or ignored) outside the private root and build output. */
function filesOutsidePrivate(dir = '.'): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = dir === '.' ? e.name : join(dir, e.name);
    if (e.isDirectory()) {
      if (dir === '.' && (NOT_SCANNED.has(e.name) || e.name.startsWith('dist'))) continue;
      if (e.name === 'node_modules') continue;
      out.push(...filesOutsidePrivate(path));
    } else out.push(path);
  }
  return out;
}

/** The directory lines of .gitignore's real-data section, as repository-relative roots (`/x/` and `x/` both -> `x/`). */
function gitignoreRealDataDirectories(): string[] {
  const text = readFileSync('.gitignore', 'utf8');
  const start = text.indexOf('# ---- Real mail data');
  expect(start, '.gitignore lost its "# ---- Real mail data" section').toBeGreaterThanOrEqual(0);
  return text
    .slice(start)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#') && !l.startsWith('!') && l.endsWith('/'))
    .map((l) => l.replace(/^\//, ''));
}

function git(args: string[]): { status: number | null; stdout: string; error?: Error } {
  const r = spawnSync('git', args, { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, ...(r.error ? { error: r.error } : {}) };
}

describe('what counts as real data', () => {
  it.each([
    'private/drafts/reply-sources.json',
    'private/corpus/inbox-golden/g001.json',
    'private/docs/rule-validation.md',
    'private/evals/triage/report-2026-12-04-private.md',
    'private/evals/triage/report-2026-12-04-private-2.answers.json',
    '.env',
    '.env.local',
    'scripts/.env',
  ])('%s holds real data', (path) => {
    expect(holdsRealData(path)).toBe(true);
  });
  it.each([
    '.env.example',
    'evals/triage/report-2026-11-18.md',
    'corpus/sample/inbox-golden/g001.json',
    'src/privacy/git-ignored.ts',
    'test/unit/no-real-data-tracked.test.ts',
    'docs/data-handling.md',
    // A name is not a place: these are not "private" any more for being called so.
    'src/private/x.json',
    'corpus/private/inbox-golden/g001.json',
  ])('%s does not', (path) => {
    expect(holdsRealData(path)).toBe(false);
  });
});

describe('PRIVATE_ROOTS is the one list, and .gitignore agrees with it', () => {
  it.each(PRIVATE_ROOTS.map((r) => [r]))(
    '.gitignore ignores the root %s and what is inside it',
    (root) => {
      expect(git(['check-ignore', '-q', '--no-index', '--', root]).status).toBe(0);
      expect(git(['check-ignore', '-q', '--no-index', '--', `${root}probe/file.json`]).status).toBe(
        0,
      );
    },
  );

  it('every directory .gitignore lists for real data is in PRIVATE_ROOTS (a root added only there fails)', () => {
    const dirs = gitignoreRealDataDirectories();
    expect(dirs.length).toBeGreaterThan(0);
    expect(dirs.filter((d) => !(PRIVATE_ROOTS as readonly string[]).includes(d))).toEqual([]);
  });

  it('a path is under a root only by prefix, never by a look-alike name', () => {
    expect(underPrivateRoot('private/corpus/inbox-golden/g001.json')).toBe(true);
    expect(underPrivateRoot('private')).toBe(true);
    expect(underPrivateRoot('corpus/private/inbox-golden/g001.json')).toBe(false);
    expect(underPrivateRoot('privateish/x.json')).toBe(false);
    expect(underPrivateRoot('corpus/sample/private.md')).toBe(false);
  });
});

describe('real data is not tracked by git', () => {
  it('git can be asked (no git, no check: a failure, not a skip)', () => {
    const r = git(['rev-parse', '--is-inside-work-tree']);
    expect(r.error).toBeUndefined();
    expect(r.stdout.trim()).toBe('true');
  });

  it('git tracks no path under private/, and no .env but .env.example', () => {
    const r = git(['ls-files', '-z', '--cached']);
    expect(r.status).toBe(0);
    const tracked = r.stdout.split('\0').filter(Boolean);
    expect(tracked.length).toBeGreaterThan(0);
    // The list, not a count: the failure names every path to untrack (git rm --cached -- <path>).
    expect(tracked.filter(holdsRealData)).toEqual([]);
  });

  it.each([
    'private/drafts/reply-sources.json',
    'private/corpus/inbox-golden/g001.json',
    'private/docs/rule-validation.md',
    'private/evals/triage/report-2099-01-01-private.md',
    'private/evals/triage/report-2099-01-01-private.answers.json',
    '.env',
    '.env.local',
  ])('.gitignore still ignores %s', (path) => {
    expect(git(['check-ignore', '-q', '--no-index', '--', path]).status).toBe(0);
  });

  it.each([
    'src/private/x.json',
    'corpus/private/inbox-golden/g001.json',
    'evals/triage/report-2099-01-01-private.md',
  ])(
    '.gitignore does NOT ignore %s: anchored at the root, a stray one fails the guard instead',
    (path) => {
      expect(git(['check-ignore', '-q', '--no-index', '--', path]).status).toBe(1);
    },
  );

  it('no file outside private/ has the old real-report name shape (report-*-private*)', () => {
    // The working tree, ignored files included: a name in a tracked directory held 15 real reports once.
    const stray = filesOutsidePrivate().filter((f) =>
      OLD_PRIVATE_REPORT_NAME.test(f.split('/').at(-1) ?? ''),
    );
    expect(stray).toEqual([]);
  });

  it('.gitignore does not ignore .env.example', () => {
    expect(git(['check-ignore', '-q', '--no-index', '--', '.env.example']).status).toBe(1);
  });
});
