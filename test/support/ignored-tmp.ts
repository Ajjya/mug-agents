import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * An ignored directory inside a temp git repository: where a test may write "real" data and pass the same
 * git-ignored check production runs (src/privacy/git-ignored.ts), not bypass it. The directory returned is
 * `<repo>/private/`, not the repository's root: a root is never "ignored" (git has nothing to ignore it with),
 * so the guard refuses it, as it would refuse the real repository's root.
 */
export function ignoredTmpDir(prefix = 'ignored-'): string {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  const r = spawnSync('git', ['init', '-q'], { cwd: repo });
  if (r.status !== 0) throw new Error(`git init failed in ${repo}`);
  writeFileSync(join(repo, '.gitignore'), '/private/\n');
  const dir = join(repo, 'private');
  mkdirSync(dir);
  return dir;
}

/** A temp directory in no git repository: the check cannot run there and must refuse. */
export function plainTmpDir(prefix = 'plain-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
