import type { ExpenseLine } from '../domain/event.schema.js';
import { centsToText } from './expense-rules.js';
import { insideEventFolder } from './receipt-files.js';

/**
 * What must hold before the expense report leaves the record. ONE place: `expense form` asks here, and `produce`
 * (specs/M6-telegram-intake.md, not built) is to ask here too, never to hold a copy of a rule.
 *
 * Built: every row has its receipt, or a recorded reason why there is none. The other three guard the produce step and
 * come with it: a receipt with no row, the merged PDF's page order against the row order, and the rows' sum against the
 * stated total.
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

/** Why the report is refused, one line per row at fault; empty when it may be produced. */
export function reportRefusals(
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
      `${String(i + 1)}. ${l.date}  ${l.merchant}  ${centsToText(l.amountCents)} ${l.currency}: ${why}`,
    ];
  });
}
