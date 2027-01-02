import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig } from '../config/env.schema.js';
import type { ExpenseLine, Handover } from '../domain/event.schema.js';
import { inFormOrder, type PageRange } from './expense-form.js';
import { pageOrderRefusals, reportRefusals } from './expense-guards.js';
import {
  ExpenseTemplateError,
  FORM_LINES,
  TEMPLATE_PATH,
  fillExpenseForm,
  workbookRefusals,
  type FormFill,
  type FormOrganiser,
} from './expense-workbook.js';
import { libreOffice, recalculationRefusals, type Recalculate } from './expense-recalc.js';
import { utcToLocal } from './local-time.js';
import { insideEventFolder } from './receipt-files.js';
import { mergeReceipts, type MergeReceipts } from './receipt-pdf.js';
import { ReceiptTextError } from './receipt-text.js';
import type { RecordContext } from './record-view.js';
import { readSignature } from './signature.js';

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
  /** Set when the signature was converted: keeps the PNG, and the original beside it. Not called by a check. */
  storeSignature?: () => string;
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

/** What of the organiser's the form is made without, and the setting that would fill it. */
export const leftBlank = (o: FormOrganiser): string[] => [
  ...(o.name ? [] : ['full name: ORGANISER_NAME']),
  ...(o.email ? [] : ['email: ORGANISER_EMAIL']),
  ...(o.phone ? [] : ['phone number: ORGANISER_PHONE']),
  ...(o.postalAddress ? [] : ['postal address: ORGANISER_POSTAL_ADDRESS']),
];

export function prepareReport(a: ReportInput): PreparedReport {
  const signature = readSignature(a.root);
  const missing = leftBlank(a.organiser);
  const lines = inFormOrder(a.lines);
  const template = join(a.root, TEMPLATE_PATH);
  const refusals = [
    ...(lines.length === 0 ? ['no expense line is on the record'] : []),
    ...(lines.length > FORM_LINES
      ? [`${String(lines.length)} lines, and the form has ${String(FORM_LINES)}`]
      : []),
    ...(existsSync(template) ? [] : [`the blank form is not at ${TEMPLATE_PATH}`]),
    ...('refusal' in signature ? [signature.refusal] : []),
    // Numbered as the record has them, which is what "expense set --at" takes.
    ...reportRefusals(a.eventId, a.lines, a.root),
  ];
  const none = (why: string[]): PreparedReport => ({
    refusals: why,
    missing,
    rows: lines.map((line) => ({ line })),
  });
  if (refusals.length > 0 || 'refusal' in signature) return none(refusals);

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
      signature: signature.png,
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
      ...(signature.store ? { storeSignature: signature.store } : {}),
      files: { form, ...(merged ? { receipts: merged.pdf } : {}) },
    };
  } catch (err) {
    if (err instanceof ReceiptTextError || err instanceof ExpenseTemplateError)
      return none([err.message]);
    throw err;
  }
}

/** The report of one event, as the record and the settings are now: the command and the daily run make it from this. */
export const reportInputOf = (
  ctx: RecordContext,
  config: Pick<AppConfig, 'ORGANISER_PHONE' | 'ORGANISER_POSTAL_ADDRESS' | 'DECK_SOFFICE'>,
  now: Date,
  root: string,
): ReportInput => ({
  eventId: ctx.event._id,
  lines: ctx.event.expenses ?? [],
  organiser: {
    ...ctx.organiser,
    ...(config.ORGANISER_PHONE ? { phone: config.ORGANISER_PHONE } : {}),
    ...(config.ORGANISER_POSTAL_ADDRESS ? { postalAddress: config.ORGANISER_POSTAL_ADDRESS } : {}),
  },
  signedOn: utcToLocal(now.toISOString(), ctx.timeZone).day,
  root,
  recalculate: libreOffice(config.DECK_SOFFICE),
});

export type HandOver = (files: { form: Buffer; receipts?: Buffer }) => Promise<Handover>;

/**
 * THE way a report comes to be, for `expense produce` and for the daily run: every check, and only then `handOver`, which
 * stores the files and records that they wait. Without it nothing is written.
 */
export async function makeReport(
  a: ReportInput,
  handOver?: HandOver,
): Promise<{ report: PreparedReport; handover?: Handover; signature?: string }> {
  const report = prepareReport(a);
  if (!report.files || !handOver) return { report };
  const signature = report.storeSignature?.();
  const handover = await handOver(report.files);
  return { report, handover, ...(signature ? { signature } : {}) };
}
