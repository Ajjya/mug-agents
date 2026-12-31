import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readZipEntries } from './docx.js';
import { rewriteZip } from './zip-write.js';

/**
 * The filled form recalculated by another program, LibreOffice, and compared with the results written beside its
 * formulas. A preview shows the written result and Excel its own, so the two must be one number, and that is measured
 * here, never assumed.
 *
 * LibreOffice is given a copy in which every written result is replaced by a wrong one. What comes back can then only
 * have been computed from the formulas: a LibreOffice that trusted what the file says would return the wrong one, and
 * the report would be refused.
 */
const WRONG_ON_PURPOSE = '-987654.25';

const SHEET_PART = /^xl\/worksheets\/sheet\d+\.xml$/;
const CELL = /<c r="([A-Z]+\d+)"((?:[^>/]|\/(?!>))*)>([\s\S]*?)<\/c>/g;
const RESULT = /<v>([\s\S]*?)<\/v>/;

/** "sheet1!I24" -> its result as written, for every formula of the workbook. */
export type FormulaResults = Map<string, string>;

const sheets = (xlsx: Buffer): [string, string][] =>
  [...readZipEntries(xlsx)]
    .filter(([name]) => SHEET_PART.test(name))
    .map(([name, b]) => [name, b.toString('utf8')]);
const refOf = (part: string, cell: string): string =>
  `${part.replace(/^.*\/|\.xml$/g, '')}!${cell}`;

export function formulaResults(xlsx: Buffer): FormulaResults {
  const out: FormulaResults = new Map();
  for (const [part, xml] of sheets(xlsx))
    for (const [, ref = '', , body = ''] of xml.matchAll(CELL))
      if (/<f\b/.test(body)) out.set(refOf(part, ref), RESULT.exec(body)?.[1] ?? '');
  return out;
}

/** The same workbook with a wrong result beside every formula. */
export function withWrongResults(xlsx: Buffer): Buffer {
  return rewriteZip(
    xlsx,
    new Map(
      sheets(xlsx).map(([part, xml]) => [
        part,
        Buffer.from(
          xml.replace(CELL, (all, _ref, _attrs, body: string) =>
            /<f\b/.test(body) ? all.replace(RESULT, `<v>${WRONG_ON_PURPOSE}</v>`) : all,
          ),
          'utf8',
        ),
      ]),
    ),
  );
}

export class RecalculationError extends Error {
  constructor(why: string) {
    super(`the totals could not be recalculated: ${why}`);
    this.name = 'RecalculationError';
  }
}

/** A workbook in, the same workbook recalculated and saved again out. */
export type Recalculate = (xlsx: Buffer) => Buffer;

/** "Recalculation on file load: always", for a workbook of Excel's. The default is to trust the file. */
const PROFILE = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<item oor:path="/org.openoffice.Office.Calc/Formula/Load"><prop oor:name="OOXMLRecalcMode" oor:op="fuse"><value>0</value></prop></item>
</oor:items>
`;

/**
 * Headless, with a profile of its own, so an open LibreOffice and the organiser's settings are left alone. The form
 * holds the organiser's address and signature: the folder is readable by them only, and removed whatever happens.
 */
export const libreOffice =
  (soffice: string): Recalculate =>
  (xlsx) => {
    if (!existsSync(soffice))
      throw new RecalculationError(`LibreOffice is not at ${soffice} (DECK_SOFFICE)`);
    const work = mkdtempSync(join(tmpdir(), 'expense-recalc-'));
    try {
      const profile = join(work, 'profile');
      mkdirSync(join(profile, 'user'), { recursive: true });
      writeFileSync(join(profile, 'user', 'registrymodifications.xcu'), PROFILE);
      writeFileSync(join(work, 'form.xlsx'), xlsx, { mode: 0o600 });
      const r = spawnSync(
        soffice,
        [
          `-env:UserInstallation=${pathToFileURL(profile).href}`,
          '--headless',
          '--convert-to',
          'xlsx:Calc MS Excel 2007 XML',
          '--outdir',
          join(work, 'out'),
          join(work, 'form.xlsx'),
        ],
        { encoding: 'utf8', timeout: 60_000 },
      );
      const made = join(work, 'out', 'form.xlsx');
      if (r.error || !existsSync(made))
        throw new RecalculationError(
          r.error?.message ?? `LibreOffice saved nothing: ${r.stderr.trim().slice(0, 300)}`,
        );
      return readFileSync(made);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  };

/** Half a hundredth of a cent: far below any amount, far above what adding decimals in binary leaves behind. */
const SAME = 0.00005;

/** Every formula whose written result is not what recalculating gives, one line each. */
export function recalculationRefusals(xlsx: Buffer, recalculate: Recalculate): string[] {
  const written = formulaResults(xlsx);
  if (written.size === 0) return ['the filled form has no formula left to recalculate'];
  let computed: FormulaResults;
  try {
    computed = formulaResults(recalculate(withWrongResults(xlsx)));
  } catch (err) {
    if (err instanceof RecalculationError) return [err.message];
    throw err;
  }
  return [...written].flatMap(([ref, w]) => {
    const c = computed.get(ref) ?? '';
    if (c === '')
      return [`${ref}: the file says ${w || 'nothing'}, and recalculating gave no result`];
    if (Number(c) === Number(WRONG_ON_PURPOSE))
      return [`${ref}: LibreOffice returned what the file said, and did not recalculate`];
    // Not a number (an error such as #REF!) is never the same.
    return w !== '' && Math.abs(Number(w) - Number(c)) < SAME
      ? []
      : [`${ref}: the file says ${w || 'nothing'}, recalculated it is ${c}`];
  });
}
