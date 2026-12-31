import { spawnSync } from 'node:child_process';
import type { PageRange } from './expense-form.js';
import { ReceiptTextError, isPdf, isReceiptImage } from './receipt-text.js';

/**
 * The receipts as ONE PDF, with macOS's own PDFKit driven by `osascript`: the way receipts are already read, so no new
 * dependency and no network. Every page of every receipt is kept (a ride invoice prints its QR code and ATCUD on a
 * second one); a photo becomes a page, no larger than A4.
 *
 * Each page also comes back drawn small, from the receipt and again from the finished PDF, so that the order can be
 * checked in the file itself and not in the list it was made from.
 */
export interface MergedReceipts {
  pdf: Buffer;
  /** Per file, in the order given: its pages in `pdf`. */
  pages: PageRange[];
  /** Per file, each of its pages as drawn from the receipt. */
  sources: Buffer[][];
  /** Each page of `pdf`, as drawn from it. */
  merged: Buffer[];
}

const JXA = String.raw`
ObjC.import('Foundation'); ObjC.import('PDFKit'); ObjC.import('AppKit');
const b64 = (data) => ObjC.unwrap(data.base64EncodedStringWithOptions(0));
function drawn(page) {
  const img = page.thumbnailOfSizeForBox($.NSMakeSize(300, 420), 0);
  return b64($.NSBitmapImageRep.imageRepWithData(img.TIFFRepresentation).TIFFRepresentation);
}
function open(f) {
  if (f.kind === 'pdf') return $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(f.path));
  const img = $.NSImage.alloc.initWithContentsOfFile(f.path);
  if (!img || img.isNil()) return img;
  const k = Math.min(1, 595 / img.size.width, 842 / img.size.height);
  img.setSize($.NSMakeSize(img.size.width * k, img.size.height * k)); // the page's size; the pixels stay
  const one = $.PDFDocument.alloc.init;
  one.insertPageAtIndex($.PDFPage.alloc.initWithImage(img), 0);
  return $.PDFDocument.alloc.initWithData(one.dataRepresentation);
}
function run(argv) {
  const out = $.PDFDocument.alloc.init; const sources = []; let n = 0;
  for (const f of JSON.parse(argv[0])) {
    const d = open(f);
    if (!d || d.isNil() || d.isLocked || Number(d.pageCount) === 0) return JSON.stringify({ error: f.path });
    const pages = [];
    for (let i = 0; i < Number(d.pageCount); i++) {
      const p = d.pageAtIndex(i);
      pages.push(drawn(p));
      out.insertPageAtIndex(p.copy, n++);
    }
    sources.push(pages);
  }
  const data = out.dataRepresentation; const back = $.PDFDocument.alloc.initWithData(data); const merged = [];
  for (let i = 0; i < Number(back.pageCount); i++) merged.push(drawn(back.pageAtIndex(i)));
  return JSON.stringify({ pdf: b64(data), sources, merged });
}`;

export type MergeReceipts = (paths: readonly string[]) => MergedReceipts;

export const mergeReceipts: MergeReceipts = (paths) => {
  const files = paths.map((path) => {
    if (isPdf(path)) return { path, kind: 'pdf' };
    if (isReceiptImage(path)) return { path, kind: 'image' };
    throw new ReceiptTextError(`${path} is not a PDF or a photo (JPEG, PNG, HEIC)`);
  });
  const r = spawnSync('osascript', ['-l', 'JavaScript', '-', JSON.stringify(files)], {
    input: JXA,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 512 * 1024 * 1024,
  });
  if (r.error || r.status !== 0)
    throw new ReceiptTextError(
      r.error
        ? `the receipts could not be put in one PDF: ${r.error.message} (it is done with macOS PDFKit)`
        : `osascript failed: ${r.stderr.trim().slice(0, 300)}`,
    );
  const got = JSON.parse(r.stdout) as {
    error?: string;
    pdf: string;
    sources: string[][];
    merged: string[];
  };
  if (got.error) throw new ReceiptTextError(`${got.error} cannot be opened (damaged or locked)`);
  const bytes = (s: string): Buffer => Buffer.from(s, 'base64');
  let next = 1;
  return {
    pdf: bytes(got.pdf),
    pages: got.sources.map((s) => {
      const from = next;
      next += s.length;
      return { from, to: next - 1 };
    }),
    sources: got.sources.map((s) => s.map(bytes)),
    merged: got.merged.map(bytes),
  };
};
