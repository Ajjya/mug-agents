import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExpenseLine } from '../domain/event.schema.js';
import { inFormOrder, type PageRange } from './expense-form.js';
import { pageOrderRefusals, reportRefusals } from './expense-guards.js';
import {
  ExpenseTemplateError,
  FORM_LINES,
  SIGNATURE_PATH,
  TEMPLATE_PATH,
  fillExpenseForm,
  workbookRefusals,
  type FormFill,
  type FormOrganiser,
} from './expense-workbook.js';
import { recalculationRefusals, type Recalculate } from './expense-recalc.js';
import { sniffImage } from './material.js';
import { insideEventFolder } from './receipt-files.js';
import { mergeReceipts, type MergeReceipts } from './receipt-pdf.js';
import { ReceiptTextError } from './receipt-text.js';

/**
 * The two files that close an event: the expense report filled in, and its receipts as one PDF, in the order of its
 * rows. Made in memory and checked there: nothing is written here, and nothing half-right is returned.
 */
interface PreparedReport {
  /** Why there is no report; the files are then absent. */
  refusals: string[];
  /** What is left out of the form, and the key or the file that would fill it. Never a refusal. */
  missing: string[];
  /** The rows as the form has them. */
  rows: { line: ExpenseLine; pages?: PageRange }[];
  files?: { form: Buffer; receipts?: Buffer };
}

export interface ReportInput {
  eventId: string;
  lines: readonly ExpenseLine[];
  organiser: FormOrganiser;
  /** The date beside the signature, an ISO day. */
  signedOn: string;
  root: string;
  /** Another program's own computation of the filled form (`libreOffice`). */
  recalculate: Recalculate;
  merge?: MergeReceipts;
}

/** The signature, or why there is none to sign with: a form nobody signed is not one to send. */
function signatureOf(root: string): { signature?: Buffer; refusals: string[] } {
  const path = join(root, SIGNATURE_PATH);
  if (!existsSync(path)) return { refusals: [`your signature is not at ${SIGNATURE_PATH}`] };
  const signature = readFileSync(path);
  return sniffImage(signature.subarray(0, 32)) === 'png'
    ? { signature, refusals: [] }
    : { refusals: [`your signature, ${SIGNATURE_PATH}, is not a PNG`] };
}

export function prepareReport(a: ReportInput): PreparedReport {
  const { signature, refusals: noSignature } = signatureOf(a.root);
  const missing = [
    ...(a.organiser.name ? [] : ['full name: ORGANISER_NAME']),
    ...(a.organiser.email ? [] : ['email: ORGANISER_EMAIL']),
    ...(a.organiser.phone ? [] : ['phone number: ORGANISER_PHONE']),
    ...(a.organiser.postalAddress ? [] : ['postal address: ORGANISER_POSTAL_ADDRESS']),
  ];
  const lines = inFormOrder(a.lines);
  const template = join(a.root, TEMPLATE_PATH);
  const refusals = [
    ...(lines.length === 0 ? ['no expense line is on the record'] : []),
    ...(lines.length > FORM_LINES
      ? [`${String(lines.length)} lines, and the form has ${String(FORM_LINES)}`]
      : []),
    ...(existsSync(template) ? [] : [`the blank form is not at ${TEMPLATE_PATH}`]),
    ...noSignature,
    // Numbered as the record has them, which is what "expense set --at" takes.
    ...reportRefusals(a.eventId, a.lines, a.root),
  ];
  const none = (why: string[]): PreparedReport => ({
    refusals: why,
    missing,
    rows: lines.map((line) => ({ line })),
  });
  if (refusals.length > 0) return none(refusals);

  try {
    // Two lines may share a receipt (one split earlier): its pages are there once, and both rows name them. A line
    // whose receipt is lost and explained has no page.
    const fileOf = (l: ExpenseLine): string | undefined =>
      l.receipt && insideEventFolder(a.eventId, l.receipt.path, a.root);
    const paths = [...new Set(lines.flatMap((l) => fileOf(l) ?? []))];
    const merged = paths.length > 0 ? (a.merge ?? mergeReceipts)(paths) : undefined;
    const rows = lines.map((line) => {
      const pages = merged?.pages[paths.indexOf(fileOf(line) ?? '')];
      return { line, ...(pages ? { pages } : {}) };
    });
    const fill: FormFill = {
      rows,
      organiser: a.organiser,
      signedOn: a.signedOn,
      ...(signature ? { signature } : {}),
    };
    const form = fillExpenseForm(readFileSync(template), fill);
    const wrong = [...(merged ? pageOrderRefusals(merged) : []), ...workbookRefusals(form, fill)];
    if (wrong.length > 0) return none(wrong);
    const differs = recalculationRefusals(form, a.recalculate);
    if (differs.length > 0) return none(differs);
    return {
      refusals: [],
      missing,
      rows,
      files: { form, ...(merged ? { receipts: merged.pdf } : {}) },
    };
  } catch (err) {
    if (err instanceof ReceiptTextError || err instanceof ExpenseTemplateError)
      return none([err.message]);
    throw err;
  }
}
