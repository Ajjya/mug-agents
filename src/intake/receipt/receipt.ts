import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import type { Event, ExpenseLine } from '../../domain/event.schema.js';
import type { ReceiptMime, ReceiptPayload, ReceiptRow } from '../../domain/proposal.schema.js';
import type { EventAdmin } from '../../events/event-admin.js';
import { parsePrintedDate } from '../../events/expense-rules.js';
import { receiptsDir } from '../../events/material.js';
import { describeParts, readReceipt } from '../../events/receipt-read.js';
import { draftRows, partItemNames, planReceipt, rowToLine } from '../../events/receipt-draft.js';
import { filePins, issuer, sha256, storedHash } from '../../events/receipt-files.js';
import { looksLikeReceipt, receiptText, ReceiptTextError } from '../../events/receipt-text.js';
import type { StructuredCall } from '../../llm/structured.js';
import { assertGitIgnored } from '../../privacy/git-ignored.js';
import { declareWrite } from '../../record/provenance.js';

/**
 * M7: a receipt sent to the bot or the page, as a proposal. The existing pipeline, unchanged: the text (PDFKit, or
 * Vision OCR for a scan or a photo), `looksLikeReceipt` before any model, `readReceipt` (the model; the text it sees is
 * masked for the customer, emails and phones, and NOT for bank details: a merchant's IBAN is a payment address),
 * `planReceipt`, `describeParts`. One receipt is one line.
 *
 * The receipt's own text is never stored: only what was read from it.
 */

export const MAX_RECEIPT_BYTES = 20 * 1024 * 1024;

const EXT: Record<ReceiptMime, string> = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/heic': '.heic',
};

/** What the bytes are, from the bytes: a client's type is not trusted. */
export function sniffReceipt(bytes: Buffer): ReceiptMime | undefined {
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png';
  if (bytes.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('latin1');
    if (['heic', 'heix', 'hevc', 'heim', 'heis', 'mif1', 'msf1'].includes(brand))
      return 'image/heic';
  }
  return undefined;
}

/** Saves the bytes under private/events/_inbox/, through the write guard. Returns the repository-relative path. */
export function saveIncoming(
  root: string,
  proposalId: string,
  bytes: Buffer,
  mime: ReceiptMime,
): string {
  const dir = join(root, 'private', 'events', '_inbox');
  assertGitIgnored(dir, { cwd: root, directory: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const abs = join(dir, `${proposalId}${EXT[mime]}`);
  writeFileSync(abs, bytes, { mode: 0o600, flag: 'wx' });
  return relative(root, abs).split(sep).join('/');
}

export interface ReceiptRead {
  read: ReceiptPayload['read'];
  reading?: ReceiptPayload['reading'];
  row?: ReceiptRow;
  flags: string[];
  /** The printed date's readings, when it is not written year first. */
  dateChoices?: string[];
  /** A photo that read back too few lines to be a receipt: nothing was proposed from it. */
  shortPhoto?: { lines: number };
  /** How much the text read gave back, whatever happened next. */
  textRead?: { lines: number; chars: number };
}

/** A photo that reads back fewer lines than this is not read further: it was shrunk, and a line from it would be wrong. */
export const MIN_PHOTO_LINES = 3;

/** The lines a read gave back that hold any text. */
export const photoLines = (text: string): number =>
  text.split('\n').filter((l) => l.trim() !== '').length;

/** Reads one receipt file. Never throws for a file it cannot read: that is a flag. */
export async function readReceiptFile(
  abs: string,
  call: StructuredCall,
  opts: { sentAsPhoto?: boolean } = {},
): Promise<ReceiptRead> {
  let text;
  try {
    text = receiptText(abs);
  } catch (err) {
    if (!(err instanceof ReceiptTextError)) throw err;
    return { read: 'unread', flags: [`cannot be read: ${err.message}`] };
  }
  const textRead = { lines: photoLines(text.text), chars: text.text.length };
  if (opts.sentAsPhoto && textRead.lines < MIN_PHOTO_LINES)
    return {
      read: 'unread',
      flags: [`a photo that read back ${String(textRead.lines)} line(s)`],
      shortPhoto: { lines: textRead.lines },
      textRead,
    };
  const looks = looksLikeReceipt(text.text);
  if (!looks.ok)
    return {
      textRead,
      read: 'unread',
      flags: [`not read as a receipt, and not sent to the model: ${looks.why}`],
    };
  const p = await readReceipt(call, text.text);
  const plan = planReceipt(p, undefined, text.read);
  const description = (await describeParts(call, partItemNames(plan))).descriptions[0];
  const [row] = draftRows(plan, [description]);
  // A date not written year first reads two ways: both readings are offered, never one chosen for the organiser.
  let dateChoices: string[] | undefined;
  if (p.date && !plan.date) {
    const readings = [parsePrintedDate(p.date, 'dmy'), parsePrintedDate(p.date, 'mdy')].filter(
      (d): d is string => d !== undefined,
    );
    dateChoices = [...new Set(readings)];
  }
  return {
    textRead,
    read: text.read,
    reading: {
      ...(p.merchant ? { merchant: p.merchant } : {}),
      ...(p.date ? { date: p.date } : {}),
      ...(p.total ? { total: p.total } : {}),
      ...(p.currency ? { currency: p.currency } : {}),
      lines: p.lines,
    },
    ...(row ? { row: { ...row, flags: row.flags } } : {}),
    flags: plan.flags.filter((f) => !(dateChoices && f.startsWith('the printed date'))),
    ...(dateChoices ? { dateChoices } : {}),
  };
}

/** The same receipt already on the event: the same file bytes, or the same issuer, date and printed total. */
export function alreadyRecorded(
  e: Event,
  payload: ReceiptPayload,
  root: string,
): ExpenseLine | undefined {
  const row = payload.row;
  return (e.expenses ?? []).find(
    (x) =>
      (x.receipt && storedHash(x.receipt.path, root) === payload.sha256) ||
      (row !== undefined &&
        issuer(x) === (row.printedMerchant ?? row.merchant) &&
        x.date === row.date &&
        x.receipt?.printedTotal === payload.reading?.total),
  );
}

/** Why a receipt cannot be written yet: the fields an expense line needs. */
export function missingForLine(row: ReceiptRow | undefined): string[] {
  if (!row) return ['everything (it was not read)'];
  return (
    ['date', 'merchant', 'description', 'category', 'currency', 'amountCents'] as const
  ).filter((f) => row[f] === undefined);
}

/**
 * Write: the file moves into the event's own receipts folder, its description is pinned to its bytes (or the pinned
 * one is used), and the line is appended, declared with the receipt as its source.
 */
export async function writeReceipt(
  proposalId: string,
  payload: ReceiptPayload,
  event: Event,
  deps: { admin: EventAdmin; root: string },
): Promise<{ event: Event; line: ExpenseLine; path: string }> {
  const row = payload.row;
  if (!row) throw new Error('this receipt was not read: there is no line to write');
  const pins = filePins(event._id, deps.root);
  const pinned = pins.get(payload.sha256);
  const description = pinned ?? row.description;
  if (description && !pinned) pins.set(payload.sha256, description);
  const dir = receiptsDir(event._id, { root: deps.root });
  const from = resolve(deps.root, payload.file);
  const base = (payload.originalName ?? 'receipt')
    .replace(/\.[^.]*$/, '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .slice(0, 60);
  const to = join(
    dir,
    `${base}-${new Date().toISOString().replace(/[:.]/g, '-')}${extname(payload.file)}`,
  );
  mkdirSync(dirname(to), { recursive: true });
  if (sha256(from) !== payload.sha256)
    throw new Error('the receipt file changed since it was read');
  renameSync(from, to);
  const path = relative(deps.root, to).split(sep).join('/');
  const r = rowToLine(
    {
      file: to,
      sha256: payload.sha256,
      read: payload.read ?? 'unread',
      ...(payload.reading?.total ? { printedTotal: payload.reading.total } : {}),
      rows: [],
      flags: payload.flags,
    },
    { ...row, ...(description ? { description } : {}) },
    path,
  );
  if ('missing' in r) {
    renameSync(to, from);
    throw new Error(`not written: no ${r.missing.join(', ')} on this receipt`);
  }
  const at = (event.expenses ?? []).length;
  let updated: Event;
  try {
    updated = await declareWrite(
      {
        via: 'receipt',
        proposalId,
        source: { kind: 'receipt', path, proposalId },
        byPath: { [`expenses.${String(at)}`]: { kind: 'receipt', path, proposalId } },
      },
      () =>
        deps.admin.patch(event._id, (ev) => {
          if (ev.version !== event.version)
            throw new Error('the record changed since: send the receipt again');
          return { expenses: [...(ev.expenses ?? []), r.line] };
        }),
    );
  } catch (err) {
    // Nothing was written: the file goes back where it was, so no receipt sits in the folder without its line.
    renameSync(to, from);
    throw err;
  }
  return { event: updated, line: r.line, path };
}
