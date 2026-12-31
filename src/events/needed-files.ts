import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { AppConfig } from '../config/env.schema.js';
import { SIGNATURE_PATH, TEMPLATE_PATH } from './expense-workbook.js';
import { sniffImage } from './material.js';
import type { Consumer, Precondition } from './readiness.js';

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
  /** What to do about it. */
  put: string;
  /** Why the file that is there will not do. */
  wrong?: (abs: string) => string | undefined;
}

type Paths = Pick<AppConfig, 'DECK_KIT' | 'DECK_PYTHON' | 'DECK_SOFFICE'>;

const neededFiles = (config: Paths): NeededFile[] => [
  {
    output: 'Expense report',
    path: SIGNATURE_PATH,
    short: 'your signature',
    put: 'put a signature image there, a PNG',
    wrong: (abs) =>
      sniffImage(readFileSync(abs).subarray(0, 32)) === 'png' ? undefined : 'it is not a PNG',
  },
  {
    output: 'Expense report',
    path: TEMPLATE_PATH,
    short: 'the blank form',
    put: 'the blank form comes with the repository: restore it',
  },
  {
    output: 'Expense report',
    path: config.DECK_SOFFICE,
    short: 'LibreOffice',
    put: 'install LibreOffice, or set DECK_SOFFICE to where it is',
  },
  {
    output: 'Event deck',
    path: config.DECK_KIT,
    short: 'the design kit',
    put: 'put the design kit there, or set DECK_KIT to where it is',
  },
  {
    output: 'Event deck',
    path: config.DECK_PYTHON,
    short: "the deck tool's Python",
    put: 'set it up as docs/outputs.md, "The event deck", says',
  },
];

/** A file an output waits for, as readiness says it. */
export interface MissingFile {
  output: Consumer;
  need: Precondition;
}

/** Read from the disk at every call: a file put there counts at once, also in a process that keeps running. */
export function missingFiles(root: string, config: Paths): MissingFile[] {
  return neededFiles(config).flatMap(({ output, path, short, put, wrong }) => {
    const abs = isAbsolute(path) ? path : join(root, path);
    const why = existsSync(abs) ? wrong?.(abs) : '';
    if (why === undefined) return [];
    return [
      {
        output,
        need: { short, what: `${path}: ${why ? `${why}; ` : ''}${put}`, owner: 'you' as const },
      },
    ];
  });
}
