import { readZipEntries } from '../../src/events/docx.js';
import type { MergeReceipts } from '../../src/events/receipt-pdf.js';
import { rewriteZip } from '../../src/events/zip-write.js';

/** The two programs an expense report is made with, without them: PDFKit's merge, and LibreOffice's sums. */
const SHEET = 'xl/worksheets/sheet1.xml';
const text = (zip: Buffer, name: string): string =>
  readZipEntries(zip).get(name)?.toString('utf8') ?? '';

/** One page per receipt, drawn as its path. */
export const fakeMerge: MergeReceipts = (paths) => {
  const drawn = paths.map((_, i) => Buffer.alloc(100, i * 50));
  return {
    pdf: Buffer.from('%PDF-'),
    pages: paths.map((_, i) => ({ from: i + 1, to: i + 1 })),
    sources: drawn.map((d) => [d]),
    merged: drawn,
  };
};
/** What LibreOffice would return for the forms here: the sums, from the cells. */
export const fakeRecalculate = (xlsx: Buffer): Buffer => {
  const sheet = text(xlsx, SHEET);
  const value = (ref: string): number =>
    Number(new RegExp(`<c r="${ref}"[^>/]*><v>([^<]*)`).exec(sheet)?.[1] ?? 0);
  const sums = Array.from({ length: 12 }, (_, i) =>
    ['E', 'F', 'G'].reduce((n, c) => n + value(`${c}${String(11 + i)}`), 0),
  );
  const out = sheet.replace(
    /(<c r="I(\d+)"[^>]*>(?:<f[^>]*\/>|<f.*?<\/f>))<v>[^<]*/g,
    (_all, head: string, row: string) =>
      `${head}<v>${String(row === '24' ? sums.reduce((a, b) => a + b, 0) : sums[Number(row) - 11])}`,
  );
  return rewriteZip(xlsx, new Map([[SHEET, Buffer.from(out)]]));
};
