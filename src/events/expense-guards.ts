import type { ExpenseLine } from '../domain/event.schema.js';
import { centsToText, expenseTotals } from './expense-rules.js';
import type { ReceiptsState } from './readiness.js';
import { insideEventFolder, orphanReceipts, receiptsState } from './receipt-files.js';
import type { MergedReceipts } from './receipt-pdf.js';

/**
 * What must hold before the expense report leaves the record. ONE place: `expense form` and `expense produce` both ask
 * here, and neither holds a copy of a rule. Four rules, each a refusal:
 *  - every row has its receipt, or a recorded reason why there is none;
 *  - every receipt kept for the event has a row;
 *  - the rows add up to the stated totals;
 *  - the merged PDF's pages are in the order of the rows (`pageOrderRefusals`: only `produce` has a PDF to ask about).
 * A rule flag (expense-rules.ts) is not one of them: a flagged line is produced, with its flag shown.
 */

/** A row the record itself leaves unexplained: no receipt, and no reason given. */
export const isUnexplained = (l: ExpenseLine): boolean => !l.receipt && !l.noReceiptReason;

/** Said wherever such a line is shown; undefined for a line with a receipt and nothing to explain. */
export const noReceiptNote = (l: ExpenseLine): string | undefined =>
  l.noReceiptReason
    ? `no receipt: ${l.noReceiptReason}`
    : isUnexplained(l)
      ? 'NO RECEIPT, and no reason recorded'
      : undefined;

/** Whether the line's receipt is on the record AND its file is in the event's own folder. */
export const hasReceiptFile = (eventId: string, l: ExpenseLine, root: string): boolean =>
  l.receipt !== undefined && insideEventFolder(eventId, l.receipt.path, root) !== undefined;

/** Why the report is refused, a line for each thing wrong; empty when it may be produced. */
export function reportRefusals(
  eventId: string,
  lines: readonly ExpenseLine[],
  root: string,
): string[] {
  return [
    ...rowsWithoutReceipt(eventId, lines, root),
    ...orphanReceipts(eventId, lines, root).map((p) => `a receipt with no row: ${p}`),
    ...totalsRefusals(lines),
  ];
}

/** What to send or to run for each kind of refusal, in full: read in the morning report as well as at the command. */
export function refusalHelp(eventId: string, refused: readonly string[]): string[] {
  const run = (rest: string): string => `npm run event -- expense ${eventId} ${rest}`;
  const has = (words: string): boolean => refused.some((r) => r.includes(words));
  return [
    ...(has('no expense line')
      ? [
          'Send its receipts to the bot, as files, and pick this event if it asks: each becomes a row once you confirm it.',
          `If there was nothing to claim, record that, and it is not asked again: npm run event -- produced ${eventId} --what expense_report`,
        ]
      : []),
    ...refused.flatMap((r) => {
      const n = /^row (\d+): .* — (?:no receipt, and no reason|its receipt is not in)/.exec(r)?.[1];
      return n === undefined
        ? []
        : [
            `Row ${n}, if there is no receipt to be had, say why, and it is shown with the row: ${run(`set --at ${n} --field no-receipt-reason --value "paid cash, no receipt issued"`)}`,
            `Row ${n}, if you have the receipt: send it to the bot, which makes its own row, then take this one out: ${run(`remove --at ${n}`)}`,
          ];
    }),
    ...(has('a receipt with no row')
      ? [
          `A receipt with no row: send that file to the bot, and once its row is there, or if it was only a copy, move the file named here out of the event's receipts folder. Nothing here deletes it.`,
        ]
      : []),
    ...(has('do not add up to one total')
      ? [`A currency read wrongly: ${run('set --at <n> --field currency --value EUR')}`]
      : []),
    ...(has('your signature') ? ['Put an image of your signature at private/signature.png.'] : []),
    ...(has('LibreOffice is not at')
      ? ['Install LibreOffice, or set DECK_SOFFICE in .env to where it is.']
      : []),
  ];
}

/** What the folder and the rows say of the report, for the list: no file is made to find out. */
export const reportState = (
  e: { _id: string; expenses?: readonly ExpenseLine[] | undefined },
  root: string,
): ReceiptsState => ({
  ...receiptsState(e._id, root),
  refused: reportRefusals(e._id, e.expenses ?? [], root).length,
});

/** The totals are computed from the rows, so what can break them is a sum across currencies. */
function totalsRefusals(lines: readonly ExpenseLine[]): string[] {
  const t = expenseTotals(lines);
  if (t.mixedCurrencies)
    return [
      `the rows do not add up to one total: they are in ${[...new Set(lines.map((l) => l.currency))].join(' and ')}, and the form is "Same currency"`,
    ];
  const rows = lines.reduce((n, l) => n + l.amountCents, 0);
  const stated = t.reimbursableCents + t.nonReimbursableCents;
  return rows === stated
    ? []
    : [`the rows add up to ${centsToText(rows)}, the stated totals to ${centsToText(stated)}`];
}

/** Two drawings of the same page differ by rounding only; another page differs by far more than one byte in a thousand. */
function samePage(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  let off = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs((a[i] ?? 0) - (b[i] ?? 0)) > 8) off++;
  return off * 1000 <= a.length;
}

/**
 * The merged PDF against the receipts in row order, page by page, as each is drawn: read from the finished file, not
 * from the list it was made from.
 */
export function pageOrderRefusals(m: Pick<MergedReceipts, 'sources' | 'merged'>): string[] {
  const want = m.sources.flat();
  if (want.length !== m.merged.length)
    return [
      `the merged PDF has ${String(m.merged.length)} page(s), the receipts ${String(want.length)}`,
    ];
  return want.flatMap((page, i) => {
    const got = m.merged[i];
    return got && samePage(page, got)
      ? []
      : [`page ${String(i + 1)} of the merged PDF is not the page the rows put there`];
  });
}

function rowsWithoutReceipt(
  eventId: string,
  lines: readonly ExpenseLine[],
  root: string,
): string[] {
  return lines.flatMap((l, i) => {
    if (l.noReceiptReason || hasReceiptFile(eventId, l, root)) return [];
    const why = l.receipt
      ? `its receipt is not in the event's folder: ${l.receipt.path}`
      : 'no receipt, and no reason recorded';
    return [
      `row ${String(i + 1)}: ${l.merchant} ${centsToText(l.amountCents)} ${l.currency}, ${l.date} — ${why}`,
    ];
  });
}
