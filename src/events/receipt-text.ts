import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readSync } from 'node:fs';
import { sniffImage } from './material.js';

/**
 * M5 §5.4: the TEXT of a receipt PDF, on this machine, with macOS's own frameworks (PDFKit for the text layer, Vision
 * for a photographed receipt with none), driven by `osascript`. No network, no new dependency, no model: the model
 * only ever sees this text, and every value it returns is checked against it.
 *
 * `read` says which it was. OCR misreads ("Pizaria" for "Pizzaria", "13,17" for "13,77"), so a receipt read by OCR is
 * shown with a warning, and every value from it is checked by the organiser against the file itself.
 */
export type ReceiptRead = 'text_layer' | 'ocr';

export interface ReceiptText {
  text: string;
  read: ReceiptRead;
}

export class ReceiptTextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReceiptTextError';
  }
}

export function isPdf(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const b = Buffer.alloc(5);
    readSync(fd, b, 0, 5, 0);
    return b.toString('latin1') === '%PDF-';
  } finally {
    closeSync(fd);
  }
}

/** A JPEG, PNG or HEIC, by its first bytes: what a phone sends. */
export function isReceiptImage(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const b = Buffer.alloc(16);
    readSync(fd, b, 0, 16, 0);
    const kind = sniffImage(b);
    return kind === 'jpeg' || kind === 'png' || kind === 'heic';
  } finally {
    closeSync(fd);
  }
}

/** Run by osascript (JavaScript for Automation). Returns JSON: per page, the text layer, or OCR'd lines with boxes. */
const JXA = String.raw`
ObjC.import('Foundation'); ObjC.import('PDFKit'); ObjC.import('AppKit'); ObjC.import('Vision');
function ocr(nsimg) {
  const req = $.VNRecognizeTextRequest.alloc.init;
  req.recognitionLevel = 0; // accurate
  req.usesLanguageCorrection = false; // never "correct" a printed word into another
  const h = $.VNImageRequestHandler.alloc.initWithDataOptions(nsimg.TIFFRepresentation, $.NSDictionary.alloc.init);
  h.performRequestsError($.NSArray.arrayWithObject(req), null);
  const out = []; const res = req.results;
  for (let i = 0; i < res.count; i++) {
    const o = res.objectAtIndex(i); const b = o.boundingBox;
    out.push({ t: ObjC.unwrap(o.topCandidates(1).objectAtIndex(0).string), x: b.origin.x, y: b.origin.y, h: b.size.height });
  }
  return out;
}
function run(argv) {
  if (argv[1] === 'image') {
    const img = $.NSImage.alloc.initWithContentsOfFile(argv[0]);
    if (!img || img.isNil()) return JSON.stringify({ error: 'not a readable image' });
    return JSON.stringify({ pages: [{ text: '', ocr: ocr(img) }] });
  }
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
  if (!doc || doc.isNil()) return JSON.stringify({ error: 'not a readable PDF' });
  const pages = [];
  for (let i = 0; i < doc.pageCount; i++) {
    const p = doc.pageAtIndex(i); const s = p.string;
    pages.push({ text: s && !s.isNil() ? ObjC.unwrap(s) : '' });
  }
  if (pages.every((p) => p.text.trim() === '')) {
    for (let i = 0; i < doc.pageCount; i++) {
      const p = doc.pageAtIndex(i); const r = p.boundsForBox(0);
      pages[i].ocr = ocr(p.thumbnailOfSizeForBox($.NSMakeSize(r.size.width * 3, r.size.height * 3), 0));
    }
  }
  return JSON.stringify({ pages });
}`;

interface OcrBox {
  t: string;
  x: number;
  y: number;
  h: number;
}
interface JxaResult {
  error?: string;
  pages?: { text: string; ocr?: OcrBox[] }[];
}

/** OCR boxes -> lines of text in reading order: boxes on the same baseline joined left to right. */
export function ocrLines(boxes: readonly OcrBox[]): string[] {
  const sorted = [...boxes].sort((a, b) => b.y - a.y);
  const rows: { y: number; h: number; boxes: OcrBox[] }[] = [];
  for (const b of sorted) {
    const row = rows.at(-1);
    if (row && Math.abs(row.y - b.y) < Math.min(row.h, b.h) * 0.6) row.boxes.push(b);
    else rows.push({ y: b.y, h: b.h, boxes: [b] });
  }
  return rows.map((r) =>
    r.boxes
      .sort((a, b) => a.x - b.x)
      .map((b) => b.t)
      .join('   '),
  );
}

export type ScriptRunner = (script: string, path: string, mode?: 'image') => string;

const osascript: ScriptRunner = (script, path, mode) => {
  const r = spawnSync('osascript', ['-l', 'JavaScript', '-', path, ...(mode ? [mode] : [])], {
    input: script,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.error || r.status !== 0)
    throw new ReceiptTextError(
      r.error
        ? 'osascript is not available here: receipts are read with macOS PDFKit and Vision'
        : `osascript failed: ${r.stderr.trim().slice(0, 300)}`,
    );
  return r.stdout;
};

/** The receipt's text. Throws ReceiptTextError when the file cannot be read: it is then REPORTED, never skipped. */
export function receiptText(path: string, run: ScriptRunner = osascript): ReceiptText {
  // M7: a photo of a receipt (sent to the bot or the page) is read by the same Vision OCR as a scanned PDF.
  const pdf = isPdf(path);
  const image = !pdf && isReceiptImage(path);
  if (!pdf && !image) throw new ReceiptTextError('not a PDF or a photo (JPEG, PNG, HEIC)');
  let parsed: JxaResult;
  try {
    parsed = JSON.parse(image ? run(JXA, path, 'image') : run(JXA, path)) as JxaResult;
  } catch (e) {
    if (e instanceof ReceiptTextError) throw e;
    throw new ReceiptTextError('the PDF reader returned something unreadable');
  }
  if (parsed.error || !parsed.pages) throw new ReceiptTextError(parsed.error ?? 'no pages');
  const ocr = parsed.pages.some((p) => p.ocr !== undefined);
  const text = parsed.pages
    .map((p) => (p.ocr ? ocrLines(p.ocr).join('\n') : p.text))
    .join('\n')
    .trim();
  if (text === '') throw new ReceiptTextError('no text on any page, and OCR found none');
  return { text, read: ocr ? 'ocr' : 'text_layer' };
}

/**
 * Whether a PDF's text looks like a receipt at all, decided in code BEFORE anything is sent to a model. A folder of
 * event material holds decks, identity documents and other PDFs; none of them may reach the model because it sat
 * beside the receipts. A receipt names itself (fatura, recibo, invoice, receipt, talão) or carries the Portuguese
 * invoice code (ATCUD), and is short.
 */
export function looksLikeReceipt(text: string): { ok: true } | { ok: false; why: string } {
  if (text.length > 12_000) return { ok: false, why: 'too long to be a receipt' };
  if (!/\b(?:fatura|factura|recibo|invoice|receipt|tal[ãa]o|ATCUD)\b/i.test(text))
    return { ok: false, why: 'it does not say it is an invoice or a receipt' };
  return { ok: true };
}
