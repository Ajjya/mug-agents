import { existsSync } from 'node:fs';

/**
 * The companion of {@link assertGitIgnored}: a command that writes real data into a git-ignored file refuses to
 * replace one that already exists. Such a file may be a human's work (a marked sample, a reviewed list), and an
 * ignored file has no history to recover it from. `overwrite` (the commands' --overwrite) replaces it anyway, and
 * says so: never a silent overwrite.
 */

export class WouldOverwriteError extends Error {
  constructor(public readonly path: string) {
    super(
      `${path} exists and was not replaced: it may hold someone's work, and a git-ignored file has no history. ` +
        `Write somewhere else, or pass ${OVERWRITE_FLAG} to replace it.`,
    );
    this.name = 'WouldOverwriteError';
  }
}

export const OVERWRITE_FLAG = '--overwrite';

export interface NoOverwriteOptions {
  overwrite?: boolean;
  warn?: (line: string) => void;
}

export function assertNotOverwriting(path: string, options: NoOverwriteOptions = {}): void {
  if (!existsSync(path)) return;
  if (!options.overwrite) throw new WouldOverwriteError(path);
  (
    options.warn ??
    ((l: string) => {
      console.error(l);
    })
  )(`${OVERWRITE_FLAG}: replacing ${path}.`);
}
