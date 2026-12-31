import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { AppConfig } from '../config/env.schema.js';
import { SIGNATURE_PATH, TEMPLATE_PATH } from './expense-workbook.js';
import type { Consumer, Precondition } from './readiness.js';
import { signatureProblem } from './signature.js';

/**
 * The files on this machine that an output cannot be made without. One that is not there blocks that output, as any
 * other precondition does (readiness.ts). It never stops the app from starting, and it is not a failure of the daily
 * run. What an output is still made without (a phone number on the expense form, a slide's image) is not here.
 */
interface NeededFile {
  output: Consumer;
  /** As it is written for the organiser: relative to the repository, or absolute where the setting is. */
  path: string;
  short: string;
  /** What it is for: `npm run init` says it (src/setup/setup.ts). */
  use: string;
  /** What to do about it. */
  put: string;
  /** For a file that is not simply there or not: why it will not do, '' when it is not there, undefined when it will. */
  problem?: (root: string) => string | undefined;
}

type Paths = Pick<AppConfig, 'DECK_KIT' | 'DECK_PYTHON' | 'DECK_SOFFICE'>;

const neededFiles = (config: Paths): NeededFile[] => [
  {
    output: 'Expense report',
    path: SIGNATURE_PATH,
    short: 'your signature',
    use: 'signs the expense form; the form is not produced without it',
    put: 'put an image of your signature there; a photo (signature.jpg, signature.heic) will do, and is converted',
    problem: signatureProblem,
  },
  {
    output: 'Expense report',
    path: TEMPLATE_PATH,
    short: 'the blank form',
    use: 'the expense form that is filled in',
    put: 'the blank form comes with the repository: restore it',
  },
  {
    output: 'Expense report',
    path: config.DECK_SOFFICE,
    short: 'LibreOffice',
    use: 'recalculates the expense form, which is not produced without it, and draws the images of the slides',
    put: 'install LibreOffice, or set DECK_SOFFICE to where it is',
  },
  {
    output: 'Event deck',
    path: config.DECK_KIT,
    short: 'the design kit',
    use: "MongoDB's own, not in this repository: the slides of the event deck, with their fonts inside; there is no deck without it",
    put: 'put the design kit there, or set DECK_KIT to where it is',
  },
  {
    output: 'Event deck',
    path: config.DECK_PYTHON,
    short: "the deck tool's Python",
    use: 'builds the event deck',
    put: 'set it up as docs/outputs.md, "The event deck", says',
  },
];

/** A file an output waits for, as readiness says it. */
export interface MissingFile {
  output: Consumer;
  need: Precondition;
}

/** Every file of the table. `missing`: what to do about it, and why the one there will not do; unset, it is there. */
export function fileStates(root: string, config: Paths): (NeededFile & { missing?: string })[] {
  return neededFiles(config).map((file) => {
    const abs = isAbsolute(file.path) ? file.path : join(root, file.path);
    const why = file.problem ? file.problem(root) : existsSync(abs) ? undefined : '';
    return why === undefined ? file : { ...file, missing: `${why ? `${why}; ` : ''}${file.put}` };
  });
}

/** Read from the disk at every call: a file put there counts at once, also in a process that keeps running. */
export function missingFiles(root: string, config: Paths): MissingFile[] {
  return fileStates(root, config).flatMap(({ output, path, short, missing }) =>
    missing === undefined
      ? []
      : [{ output, need: { short, what: `${path}: ${missing}`, owner: 'you' as const } }],
  );
}
