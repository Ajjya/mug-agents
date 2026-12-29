import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { PRIVATE_ROOTS, underPrivateRoot } from './private-roots.js';

/**
 * The ONE check every command that writes real mail data to disk runs before it writes (validate-rules,
 * export-golden, the triage eval report on a real set, export-reply-sources), and that import-roles runs
 * before it reads one. A help text saying "must be git-ignored" did nothing; this refuses.
 *
 * The destination must be git-ignored in the repository that contains it, as `git check-ignore` answers, AND be
 * inside a PRIVATE_ROOT (src/privacy/private-roots.ts): an ignored folder that is not a private root is refused, so
 * the list stays the only place such data goes, and a file name never makes anything private.
 * A tracked file is never "ignored", even under an ignore pattern, so it is refused too, with the command
 * that untracks it. Where no git repository contains the destination (a temp folder, say), or git cannot be
 * run, nothing can be checked: that is refused as well. `allowUnignored` (the commands' `--allow-unignored`)
 * overrides a refusal, and says so on stderr: never a silent write.
 */

export class NotGitIgnoredError extends Error {
  constructor(
    public readonly path: string,
    message: string,
  ) {
    super(message);
    this.name = 'NotGitIgnoredError';
  }
}

export const ALLOW_UNIGNORED_FLAG = '--allow-unignored';

export interface GitIgnoredOptions {
  /** The commands' --allow-unignored: write anyway, with a warning. */
  allowUnignored?: boolean;
  /** Relative paths resolve against this. Default: process.cwd(). */
  cwd?: string;
  /** Where the override's warning goes. Default: console.error. */
  warn?: (line: string) => void;
  /**
   * The destination is a directory the command will create (export-golden's --out). git matches a `dir/` pattern
   * only against a path it knows is a directory, and a path that does not exist yet is not known to be one, so
   * `private` would be refused under `private/`. An existing directory, or a path ending in `/`, counts anyway.
   */
  directory?: boolean;
}

type Verdict =
  | { ok: true }
  | { ok: false; reason: 'no-repo' | 'git-failed'; detail: string }
  | {
      ok: false;
      reason: 'not-ignored' | 'tracked' | 'not-private-root';
      repo: string;
      rel: string;
    };

const git = (cwd: string, args: string[]) =>
  spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** The path with its nearest existing ancestor resolved through symlinks (/tmp -> /private/tmp). */
function realish(abs: string): { existing: string; full: string } {
  let existing = abs;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    rest.unshift(basename(existing));
    existing = parent;
  }
  const real = realpathSync(existing);
  const dir = statSync(real).isDirectory() ? real : dirname(real);
  return { existing: dir, full: join(real, ...rest) };
}

function verdict(path: string, cwd: string, directory: boolean): Verdict {
  const abs = resolve(cwd, path);
  const { existing, full } = realish(abs);
  const isDir =
    directory || /[\\/]$/.test(path) || (existsSync(abs) && statSync(abs).isDirectory());
  const top = git(existing, ['rev-parse', '--show-toplevel']);
  if (top.error) return { ok: false, reason: 'git-failed', detail: top.error.message };
  if (top.status !== 0) return { ok: false, reason: 'no-repo', detail: existing };
  const repo = realpathSync(top.stdout.trim());
  const rel = relative(repo, full).split(sep).join('/');
  if (rel === '' || rel === '.git' || rel.startsWith('.git/')) {
    return { ok: false, reason: 'not-ignored', repo, rel: rel || '.' };
  }
  const tracked = git(repo, ['ls-files', '--', rel]);
  if (tracked.status === 0 && tracked.stdout.trim() !== '') {
    return { ok: false, reason: 'tracked', repo, rel };
  }
  const ignored = git(repo, ['check-ignore', '-q', '--', isDir ? `${rel}/` : rel]);
  if (ignored.status === 0) {
    return underPrivateRoot(isDir ? `${rel}/` : rel)
      ? { ok: true }
      : { ok: false, reason: 'not-private-root', repo, rel };
  }
  if (ignored.status === 1) return { ok: false, reason: 'not-ignored', repo, rel };
  return {
    ok: false,
    reason: 'git-failed',
    detail: ignored.stderr.trim() || `git check-ignore exited ${String(ignored.status)}`,
  };
}

function explain(path: string, v: Exclude<Verdict, { ok: true }>): string {
  switch (v.reason) {
    case 'not-ignored':
      return [
        `Refusing to write real mail data to ${path}: git does not ignore it (repository ${v.repo}).`,
        `Add this line to ${join(v.repo, '.gitignore')}, then run the command again:`,
        `  /${v.rel}`,
        'Nothing was written.',
      ].join('\n');
    case 'not-private-root':
      return [
        `Refusing to write real mail data to ${path}: git ignores it, but ${v.rel} is not a private root.`,
        `Real data goes under one of: ${PRIVATE_ROOTS.join(', ')} (src/privacy/private-roots.ts).`,
        'Nothing was written.',
      ].join('\n');
    case 'tracked':
      return [
        `Refusing to write real mail data to ${path}: git TRACKS ${v.rel} (repository ${v.repo}).`,
        'An ignore line does not untrack a file. Untrack it and ignore it:',
        `  git rm --cached -r -- '${v.rel}'`,
        `  echo '/${v.rel}' >> .gitignore`,
        'Nothing was written.',
      ].join('\n');
    case 'no-repo':
      return [
        `Refusing to write real mail data to ${path}: ${v.detail} is not inside a git repository, so`,
        'whether the path is git-ignored cannot be checked.',
        `Nothing was written. If this place is safe for real mail, pass ${ALLOW_UNIGNORED_FLAG}.`,
      ].join('\n');
    case 'git-failed':
      return [
        `Refusing to write real mail data to ${path}: git could not say whether it is ignored (${v.detail}).`,
        `Nothing was written. If this place is safe for real mail, pass ${ALLOW_UNIGNORED_FLAG}.`,
      ].join('\n');
  }
}

/** Throws NotGitIgnoredError unless `path` is git-ignored (or the caller passed allowUnignored). */
export function assertGitIgnored(path: string, options: GitIgnoredOptions = {}): void {
  const v = verdict(path, options.cwd ?? process.cwd(), options.directory ?? false);
  if (v.ok) return;
  const message = explain(path, v);
  if (options.allowUnignored) {
    const warn =
      options.warn ??
      ((line: string) => {
        console.error(line);
      });
    warn(
      `WARNING ${ALLOW_UNIGNORED_FLAG}: writing anyway.\n${message.replace(/\nNothing was written\..*$/s, '')}`,
    );
    return;
  }
  throw new NotGitIgnoredError(path, message);
}
