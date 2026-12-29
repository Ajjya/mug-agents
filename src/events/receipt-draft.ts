import { z } from 'zod';
import {
  EXPENSE_CATEGORIES,
  ExpenseLineSchema,
  IsoDaySchema,
  ReceiptLineSchema,
  type ExpenseCategory,
  type ExpenseLine,
  type ReceiptLine,
} from '../domain/event.schema.js';
import {
  CATEGORY_HEADINGS,
  applyRules,
  categoryOf,
  formMerchant,
  centsToText,
  expenseTotals,
  parsePrintedDate,
  printedToCents,
  type DateOrder,
} from './expense-rules.js';
import type { ReceiptProposal } from './receipt-read.js';
import { currencyCode } from './receipt-read.js';

/**
 * M5 §5.4: a receipt -> a FINISHED DRAFT of its expense lines, derived, never asked. The organiser reviews the result
 * as one table and corrects what is wrong afterwards (`expense set|add|remove`); nothing is written until they accept
 * it (`expense accept`).
 *
 * Every field is derived here, in code, from what the reading copied: the date by the --date-order given, the
 * merchant as printed, the category from printed words (`categoryOf`), the form's merchant by rule (`formMerchant`: a
 * ride shows its platform). ONE RECEIPT IS ONE LINE, its amount the printed total; nothing is recomputed from the item
 * lines, and nothing about reimbursability is derived from them: every row is reimbursable, and the organiser decides
 * otherwise in the database. The description is the one field a model writes, from the item names (receipt-read.ts).
 * What cannot be derived is FLAGGED on the row, never asked: a receipt that cannot be read, a category no printed word
 * determines, a date the order cannot resolve. No model here.
 */

export const DraftRowSchema = z
  .object({
    date: IsoDaySchema.optional(),
    /** What the form shows: the fiscal name as printed, or a ride's platform. */
    merchant: z.string().min(1).optional(),
    /** The issuer's name as printed, when the form shows another; and the rule that chose it. */
    printedMerchant: z.string().min(1).optional(),
    merchantRule: z.string().optional(),
    description: z.string().min(1).optional(),
    category: z.enum(EXPENSE_CATEGORIES).optional(),
    /** The rule, and the printed text it matched, that set the category. */
    categoryRule: z.string(),
    currency: z.string().optional(),
    amountCents: z.number().int().positive().optional(),
    /** Always true from the tool: reimbursability is the organiser's, set in the database. */
    reimbursable: z.boolean(),
    lines: z.array(ReceiptLineSchema),
    flags: z.array(z.string()),
  })
  .strict();
export type DraftRow = z.infer<typeof DraftRowSchema>;

export const ReceiptDraftSchema = z
  .object({
    /** The receipt file read, absolute, and its hash: accept refuses a file that changed since. */
    file: z.string(),
    sha256: z.string().optional(),
    read: z.enum(['text_layer', 'ocr', 'unread']),
    printedTotal: z.string().optional(),
    rows: z.array(DraftRowSchema),
    /** About the whole receipt; shown on each of its rows. */
    flags: z.array(z.string()),
  })
  .strict();
export type ReceiptDraft = z.infer<typeof ReceiptDraftSchema>;

export const DraftFileSchema = z
  .object({
    eventId: z.string(),
    createdAt: z.string(),
    dateOrder: z.string().optional(),
    receipts: z.array(ReceiptDraftSchema),
  })
  .strict();
export type DraftFile = z.infer<typeof DraftFileSchema>;

export interface PlannedReceipt {
  date?: string;
  merchant?: string;
  printedMerchant?: string;
  merchantRule?: string;
  currency?: string;
  totalCents?: number;
  category?: ExpenseCategory;
  categoryRule: string;
  /** The receipt's one line: its printed total and its printed lines. An array so the description call is uniform. */
  parts: { amountCents?: number; lines: ReceiptLine[] }[];
  flags: string[];
}

/** Everything but the description, derived from the reading. */
export function planReceipt(
  p: Omit<ReceiptProposal, 'calls'>,
  order: DateOrder | undefined,
  read: 'text_layer' | 'ocr',
): PlannedReceipt {
  const flags: string[] = [];
  if (read === 'ocr')
    flags.push(
      'read by OCR from a photo: the merchant and amounts may be misread; compare with the receipt',
    );
  for (const r of p.refused)
    flags.push(`the reading returned ${r.field} "${r.value}", ${r.reason}: dropped`);

  let date: string | undefined;
  if (!p.date) flags.push('no date read');
  else {
    date = parsePrintedDate(p.date, order);
    if (!date)
      flags.push(
        `the printed date "${p.date}" is not resolved by --date-order ${order ?? '(none given)'}`,
      );
  }
  if (!p.merchant) flags.push('no merchant read');
  const currency = currencyCode(p.currency);
  if (!currency) flags.push(`no currency read${p.currency ? ` ("${p.currency}")` : ''}`);

  const items = p.lines.filter((l) => l.kind === 'item').map((l) => l.text);
  const cat = categoryOf(p.merchant, items);
  let category: ExpenseCategory | undefined;
  let categoryRule: string;
  if (cat === undefined) {
    categoryRule = '(none)';
    flags.push('no item name or merchant word determines the category');
  } else if ('ambiguous' in cat) {
    categoryRule = '(ambiguous)';
    flags.push(`the printed words point at more than one category: ${cat.ambiguous}`);
  } else {
    category = cat.category;
    categoryRule = cat.rule;
  }

  const shown = p.merchant ? formMerchant(p.merchant, category, p.text) : undefined;
  const base = {
    categoryRule,
    flags,
    ...(date ? { date } : {}),
    ...(shown ? { merchant: shown.merchant } : {}),
    ...(shown?.rule && p.merchant ? { printedMerchant: p.merchant, merchantRule: shown.rule } : {}),
    ...(currency ? { currency } : {}),
    ...(category ? { category } : {}),
  };
  const totalCents = p.total ? printedToCents(p.total) : undefined;
  if (totalCents === undefined) {
    flags.push(p.total ? `the printed total "${p.total}" is not an amount` : 'no total read');
    return { ...base, parts: [{ lines: p.lines }] };
  }
  return { ...base, totalCents, parts: [{ amountCents: totalCents, lines: p.lines }] };
}

/** The item names of each part: what the description is written from. */
export function partItemNames(plan: PlannedReceipt): string[][] {
  return plan.parts.map((x) => x.lines.filter((l) => l.kind === 'item').map((l) => l.text));
}

/** The draft's note on a receipt the record already holds when the draft is made. */
export const ALREADY_RECORDED = 'already in the record';

/** The plan and the proposed descriptions -> the draft's rows. */
export function draftRows(
  plan: PlannedReceipt,
  descriptions: readonly (string | undefined)[],
): DraftRow[] {
  return plan.parts.map((part, i) => {
    const flags: string[] = [];
    const description = descriptions[i];
    if (!description) flags.push('no description proposed');
    if (plan.category)
      flags.push(...applyRules({ category: plan.category, description: description ?? '' }).flags);
    return DraftRowSchema.parse({
      ...(plan.date ? { date: plan.date } : {}),
      ...(plan.merchant ? { merchant: plan.merchant } : {}),
      ...(plan.printedMerchant ? { printedMerchant: plan.printedMerchant } : {}),
      ...(plan.merchantRule ? { merchantRule: plan.merchantRule } : {}),
      ...(description ? { description } : {}),
      ...(plan.category ? { category: plan.category } : {}),
      categoryRule: plan.categoryRule,
      ...(plan.currency ? { currency: plan.currency } : {}),
      ...(part.amountCents !== undefined && part.amountCents > 0
        ? { amountCents: part.amountCents }
        : {}),
      reimbursable: true,
      lines: part.lines,
      flags,
    });
  });
}

/** The draft's rows as expense lines, or why a row cannot be one yet (a field is missing). */
export function rowToLine(
  d: ReceiptDraft,
  row: DraftRow,
  stored: string,
): { line: ExpenseLine } | { missing: string[] } {
  const missing = (
    ['date', 'merchant', 'description', 'category', 'currency', 'amountCents'] as const
  ).filter((f) => row[f] === undefined);
  if (missing.length > 0) return { missing };
  // A note about the draft's moment ("already in the record") is not a fact about the line: it is never stored.
  const reasons = [...d.flags, ...row.flags].filter((f) => !f.startsWith(ALREADY_RECORDED));
  return {
    line: ExpenseLineSchema.parse({
      date: row.date,
      merchant: row.merchant,
      description: row.description,
      category: row.category,
      currency: row.currency,
      amountCents: row.amountCents,
      reimbursable: row.reimbursable,
      ...(reasons.length > 0 ? { reasons } : {}),
      receipt: {
        path: stored,
        ...(row.printedMerchant ? { merchant: row.printedMerchant } : {}),
        lines: row.lines,
        printedTotal: d.printedTotal ?? '',
        read: d.read === 'unread' ? 'text_layer' : d.read,
      },
    }),
  };
}

/**
 * The draft's rows that are not in the record yet, as expense lines: what `expense check` compares a form with
 * besides the record. A receipt already recorded (same issuer, date and printed total) is the record's; a row with a
 * missing field is left out and counted.
 */
export function pendingDraftLines(
  draft: DraftFile,
  recorded: readonly ExpenseLine[],
): { lines: ExpenseLine[]; incomplete: number } {
  const lines: ExpenseLine[] = [];
  let incomplete = 0;
  for (const d of draft.receipts) {
    const first = d.rows[0];
    if (
      first &&
      recorded.some(
        (x) =>
          (x.receipt?.merchant ?? x.merchant) === (first.printedMerchant ?? first.merchant) &&
          x.date === first.date &&
          x.receipt?.printedTotal === d.printedTotal,
      )
    )
      continue;
    for (const row of d.rows) {
      const r = rowToLine(d, row, d.file);
      if ('line' in r) lines.push(r.line);
      else incomplete += 1;
    }
  }
  return { lines, incomplete };
}

// ---- the table ------------------------------------------------------------------------------------------

const COLUMNS = [
  '#',
  'date',
  'merchant',
  'description',
  'category',
  'amount',
  'reimb.',
  'receipt',
  'category set by',
  'flags',
] as const;

function table(rows: readonly string[][]): string {
  const widths = COLUMNS.map((c, i) => Math.max(c.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: readonly string[]): string =>
    cells
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join(' | ')
      .trimEnd();
  return [line(COLUMNS), widths.map((w) => '-'.repeat(w)).join('-+-'), ...rows.map(line)].join(
    '\n',
  );
}

const basename = (p: string): string => p.split(/[\\/]/).pop() ?? p;

/** The whole draft: one table, then the flags by number and the merchant rules. */
export function renderDraft(drafts: readonly ReceiptDraft[]): string {
  const flagNo = new Map<string, number>();
  const flagText: string[] = [];
  const mark = (receipt: string, f: string): string => {
    const key = `${receipt}\u0000${f}`;
    let n = flagNo.get(key);
    if (n === undefined) {
      n = flagText.length + 1;
      flagNo.set(key, n);
      flagText.push(`[${String(n)}] ${receipt}: ${f}`);
    }
    return `!${String(n)}`;
  };
  const rows: string[][] = [];
  const notes: string[] = [];
  const lines: ExpenseLine[] = [];
  let n = 0;
  for (const d of drafts) {
    const name = basename(d.file);
    if (d.rows.length === 0) {
      rows.push([
        '-',
        '',
        '',
        '',
        '',
        '',
        '',
        name,
        '',
        d.flags.map((f) => mark(name, f)).join(' '),
      ]);
      continue;
    }
    for (const r of d.rows) {
      n += 1;
      const flags = [...d.flags, ...r.flags].map((f) => mark(name, f));
      rows.push([
        String(n),
        r.date ?? '?',
        r.merchant ?? '?',
        r.description ?? '?',
        r.category ? CATEGORY_HEADINGS[r.category] : '?',
        r.amountCents === undefined ? '?' : `${centsToText(r.amountCents)} ${r.currency ?? '?'}`,
        r.reimbursable ? 'yes' : 'NO',
        name,
        r.categoryRule,
        flags.join(' '),
      ]);
      if (r.merchantRule && r.printedMerchant)
        notes.push(
          `row ${String(n)} merchant "${r.merchant ?? ''}": ${r.merchantRule}; printed issuer "${r.printedMerchant}" kept on the line`,
        );
      if (r.amountCents !== undefined && r.category)
        lines.push({
          date: r.date ?? '2000-01-01',
          merchant: r.merchant ?? '?',
          description: r.description ?? '?',
          category: r.category,
          currency: r.currency ?? '?',
          amountCents: r.amountCents,
          reimbursable: r.reimbursable,
        });
    }
  }
  const t = expenseTotals(lines);
  const out = [table(rows)];
  out.push(
    `\nComputed from the rows: reimbursable ${centsToText(t.reimbursableCents)}, not reimbursable ${centsToText(t.nonReimbursableCents)}${t.mixedCurrencies ? ' (MORE THAN ONE CURRENCY)' : ''}`,
  );
  if (flagText.length > 0) out.push(`\nFlags:\n${flagText.map((f) => `  ${f}`).join('\n')}`);
  else out.push('\nFlags: none');
  if (notes.length > 0) out.push(`\nNotes:\n${notes.map((x) => `  ${x}`).join('\n')}`);
  return out.join('\n');
}
