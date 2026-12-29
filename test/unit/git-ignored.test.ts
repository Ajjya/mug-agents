import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NotGitIgnoredError, assertGitIgnored } from '../../src/privacy/git-ignored.js';
import { PRIVATE_ROOTS } from '../../src/privacy/private-roots.js';
import { ignoredTmpDir, plainTmpDir } from '../support/ignored-tmp.js';

/** A fresh repository with `private/` ignored and one tracked file. */
function repo(): string {
  const dir = plainTmpDir('guard-repo-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(dir, '.gitignore'), 'private/\n');
  mkdirSync(join(dir, 'docs'));
  writeFileSync(join(dir, 'docs', 'tracked.md'), 'x\n');
  spawnSync('git', ['add', '-A'], { cwd: dir });
  return dir;
}

const refusal = (fn: () => void): NotGitIgnoredError => {
  try {
    fn();
  } catch (err) {
    if (err instanceof NotGitIgnoredError) return err;
    throw err;
  }
  throw new Error('expected a refusal');
};

describe('assertGitIgnored: real data is written only where git ignores it', () => {
  it('an ignored path passes, whether or not it exists yet', () => {
    const cwd = repo();
    expect(() => {
      assertGitIgnored('private/drafts/reply-sources.json', { cwd });
      assertGitIgnored('private', { cwd, directory: true });
      assertGitIgnored('private/', { cwd });
    }).not.toThrow();
  });

  it('a directory that does not exist yet is checked as a directory only when the caller says so', () => {
    const cwd = repo();
    // git matches `private/` only against a known directory: as a plain (file) path, `private` is not ignored.
    expect(
      refusal(() => {
        assertGitIgnored('private', { cwd });
      }).message,
    ).toMatch(/\/private$/m);
  });

  it('a path git does not ignore is refused, naming the path and the .gitignore line to add', () => {
    const cwd = repo();
    const err = refusal(() => {
      assertGitIgnored('reports/real.md', { cwd });
    });
    expect(err.path).toBe('reports/real.md');
    expect(err.message).toContain('reports/real.md');
    expect(err.message).toMatch(/^ {2}\/reports\/real\.md$/m);
    expect(err.message).toMatch(/Nothing was written/);
  });

  it('an ignored path that is not a PRIVATE_ROOT is refused, naming the roots', () => {
    const cwd = repo();
    writeFileSync(join(cwd, '.gitignore'), 'private/\nscratch/\n');
    const err = refusal(() => {
      assertGitIgnored('scratch/real.md', { cwd });
    });
    expect(err.message).toContain('is not a private root');
    for (const root of PRIVATE_ROOTS) expect(err.message).toContain(root);
    expect(() => {
      assertGitIgnored('private/real.md', { cwd });
    }).not.toThrow();
  });

  it('a TRACKED file is refused even when a pattern would ignore it, with the command that untracks it', () => {
    const cwd = repo();
    writeFileSync(join(cwd, '.gitignore'), 'private/\ndocs/\n');
    const err = refusal(() => {
      assertGitIgnored('docs/tracked.md', { cwd });
    });
    expect(err.message).toMatch(/TRACKS docs\/tracked\.md/);
    expect(err.message).toContain("git rm --cached -r -- 'docs/tracked.md'");
  });

  it('outside any git repository the check cannot run: refused, and it says so', () => {
    const dir = plainTmpDir();
    const err = refusal(() => {
      assertGitIgnored(join(dir, 'report.md'));
    });
    expect(err.message).toMatch(/not inside a git repository/);
    expect(err.message).toContain('--allow-unignored');
  });

  it('--allow-unignored writes anyway, never silently', () => {
    const lines: string[] = [];
    const warn = (l: string): void => {
      lines.push(l);
    };
    assertGitIgnored(join(plainTmpDir(), 'report.md'), { allowUnignored: true, warn });
    assertGitIgnored('reports/real.md', { cwd: repo(), allowUnignored: true, warn });
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l).toMatch(/^WARNING --allow-unignored: writing anyway/);
    expect(lines.join('\n')).not.toMatch(/Nothing was written/);
  });

  it('the test helper is a real ignored repository, so tests pass the check rather than bypass it', () => {
    const dir = ignoredTmpDir();
    expect(existsSync(join(dir, '..', '.git'))).toBe(true);
    expect(() => {
      assertGitIgnored(join(dir, 'out', 'g001.json'));
      assertGitIgnored(dir, { directory: true });
    }).not.toThrow();
    // The repository's root is never ignored: refused, as the real repository's root would be.
    expect(
      refusal(() => {
        assertGitIgnored(join(dir, '..'), { directory: true });
      }),
    ).toBeInstanceOf(NotGitIgnoredError);
  });

  it('in this repository: the real-data destinations pass, a source path does not', () => {
    expect(() => {
      assertGitIgnored('private/drafts/reply-sources.json');
      assertGitIgnored('private/corpus/inbox-golden');
      assertGitIgnored('private/evals/triage/report-2099-01-01-private.md');
    }).not.toThrow();
    // The old places are refused now: private-ness is the root, not a name.
    refusal(() => {
      assertGitIgnored('corpus/private/inbox-golden');
    });
    refusal(() => {
      assertGitIgnored('evals/triage/report-2099-01-01-private.md');
    });
    refusal(() => {
      assertGitIgnored('src/private/x.json');
    });
    refusal(() => {
      assertGitIgnored('src/zz-golden-output');
    });
    refusal(() => {
      assertGitIgnored('corpus/sample/inbox-golden-real');
    });
  });
});
