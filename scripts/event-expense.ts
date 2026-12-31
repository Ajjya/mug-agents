import { declareWrite, typedCommand, type WriteSource } from '../src/record/provenance.js';
import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import {
  EXPENSE_CATEGORIES,
  ExpenseLineSchema,
  type Event,
  type ExpenseCategory,
  type ExpenseLine,
  type Handover,
  type ReceiptLine,
} from '../src/domain/event.schema.js';
import type { StructuredCall } from '../src/llm/structured.js';
import type { EventAdmin } from '../src/events/event-admin.js';
import {
  CATEGORY_HEADINGS,
  DATE_ORDERS,
  applyRules,
  centsToText,
  expenseTotals,
  parsePrintedDate,
  typedToCents,
  type DateOrder,
} from '../src/events/expense-rules.js';
import { hasReceiptFile, noReceiptNote, reportRefusals } from '../src/events/expense-guards.js';
import {
  checkForm,
  formDescription,
  readExpenseForm,
  renderExpenseForm,
} from '../src/events/expense-form.js';
import { prepareReport, type ReportInput } from '../src/events/expense-produce.js';
import { receiptDraftPath, storeFile } from '../src/events/material.js';
import { describeParts, readReceipt } from '../src/events/receipt-read.js';
import {
  allOrphans,
  filePins,
  issuer,
  orphanReceipts,
  type InboxOwner,
  sha256,
  storedHash,
  type DescriptionPins,
} from '../src/events/receipt-files.js';
import {
  ALREADY_RECORDED,
  DraftFileSchema,
  draftRows,
  pendingDraftLines,
  partItemNames,
  planReceipt,
  renderDraft,
  rowToLine,
  type DraftFile,
  type ReceiptDraft,
} from '../src/events/receipt-draft.js';
import { ReceiptTextError, looksLikeReceipt, receiptText } from '../src/events/receipt-text.js';

/**
 * `event receipts` and `event expense`: the expense report (spec §4, §5.4). `receipts` DERIVES a finished draft and
 * prints it as one table; nothing is asked, and nothing is written to the record until `expense accept`. The
 * organiser corrects what is wrong afterwards with `expense set|add|remove`.
 */

export class ExpenseUsageError extends Error {}

export interface ExpenseDeps {
  admin: Pick<EventAdmin, 'find' | 'patch'>;
  /** Repository root for the draft and stored receipts (default: cwd). */
  root?: string;
  /** Receipt proposals' files (M7), so cancelled ones left in private/events/_inbox/ are listed as orphans. */
  inbox?: readonly InboxOwner[];
}

function dateOrderOf(v: string | undefined): DateOrder | undefined {
  if (v === undefined) return undefined;
  const o = v.toLowerCase();
  if (!(DATE_ORDERS as readonly string[]).includes(o))
    throw new ExpenseUsageError(`--date-order is one of ${DATE_ORDERS.join(', ')}`);
  return o as DateOrder;
}

function tag(l: ReceiptLine): string {
  return l.kind === 'discount' ? '      discount' : '';
}

function printLines(lines: readonly ReceiptLine[]): void {
  for (const l of lines)
    console.log(`      ${l.kind === 'discount' ? '  ' : ''}${l.text}  ${l.printed}${tag(l)}`);
}

// ---- receipts: a derived draft ----------------------------------------------------------------------

/** One receipt file -> its draft. Never throws for a file it cannot read: that is a flag on the draft. */
export async function draftReceipt(
  file: string,
  order: DateOrder | undefined,
  call: StructuredCall,
  recorded: readonly ExpenseLine[],
  read: (path: string) => { text: string; read: 'text_layer' | 'ocr' } = receiptText,
  { pins, root }: { pins?: DescriptionPins; root?: string } = {},
): Promise<ReceiptDraft> {
  const unread = (why: string): ReceiptDraft => ({ file, read: 'unread', rows: [], flags: [why] });
  if (extname(file).toLowerCase() !== '.pdf')
    return unread('cannot be read: not a PDF (receipts are PDFs)');
  let text;
  try {
    text = read(file);
  } catch (err) {
    if (!(err instanceof ReceiptTextError)) throw err;
    return unread(`cannot be read: ${err.message}`);
  }
  const looks = looksLikeReceipt(text.text);
  if (!looks.ok) return unread(`not read as a receipt, and not sent to the model: ${looks.why}`);
  const hash = sha256(file);
  const p = await readReceipt(call, text.text);
  const plan = planReceipt(p, order, text.read);
  // The description, in this order: the accepted line's (never rewritten by a new draft); the one pinned to these
  // bytes when the receipt was first described; a new one from the model, pinned at once. Same bytes, same words.
  const inRecord = recorded.find(
    (x) =>
      (x.receipt && storedHash(x.receipt.path, root) === hash) ||
      (issuer(x) === (plan.printedMerchant ?? plan.merchant) &&
        x.date === plan.date &&
        x.receipt?.printedTotal === p.total),
  );
  let description = inRecord?.description ?? pins?.get(hash);
  if (description === undefined) {
    description = (await describeParts(call, partItemNames(plan))).descriptions[0];
    if (description !== undefined) pins?.set(hash, description);
  }
  const rows = draftRows(plan, [description]);
  if (inRecord)
    plan.flags.push(
      `${ALREADY_RECORDED} (same receipt file, or same issuer, date and printed total): accept skips it while it is; its description is the recorded one`,
    );
  return {
    file,
    sha256: hash,
    read: text.read,
    ...(p.total ? { printedTotal: p.total } : {}),
    rows,
    flags: plan.flags,
  };
}

export async function receiptsCommand(
  e: Event,
  dir: string,
  dateOrderArg: string | undefined,
  call: StructuredCall,
  { root }: ExpenseDeps,
): Promise<number> {
  const order = dateOrderOf(dateOrderArg);
  const abs = resolve(dir);
  const files = readdirSync(abs)
    .filter((n) => !n.startsWith('.'))
    .map((n) => join(abs, n))
    .filter((p) => statSync(p).isFile())
    .sort();
  const drafts: ReceiptDraft[] = [];
  const pins = filePins(e._id, root);
  for (const file of files)
    drafts.push(
      await draftReceipt(file, order, call, e.expenses ?? [], receiptText, {
        pins,
        ...(root ? { root } : {}),
      }),
    );
  const draft: DraftFile = {
    eventId: e._id,
    createdAt: new Date().toISOString(),
    ...(order ? { dateOrder: order } : {}),
    receipts: drafts,
  };
  const at = receiptDraftPath(e._id, root ? { root } : {});
  writeFileSync(at.abs, `${JSON.stringify(draft, null, 2)}\n`, { mode: 0o600 });
  console.log(`Draft for "${e.title}" (${e._id}), ${String(files.length)} file(s) in ${abs}:\n`);
  console.log(renderDraft(drafts));
  console.log(
    `\nNothing is written to the record. The draft is kept at ${at.rel}.\nTo write it: npm run event -- expense ${e._id} accept\nThen correct what is wrong: expense set --at <n> --field <f> --value "...", expense add, expense remove --at <n>.`,
  );
  return 0;
}

// ---- expense ----------------------------------------------------------------------------------------

export interface ExpenseArgs {
  sub: string | undefined;
  date?: string | undefined;
  merchant?: string | undefined;
  description?: string | undefined;
  amount?: string | undefined;
  category?: string | undefined;
  currency?: string | undefined;
  at?: string | undefined;
  form?: string | undefined;
  field?: string | undefined;
  value?: string | undefined;
  noReceiptReason?: string | undefined;
}

const SETTABLE = [
  'date',
  'merchant',
  'description',
  'category',
  'amount',
  'currency',
  'no-receipt-reason',
] as const;

function isoDate(v: string, flag: string): string {
  // An explicit format, only: a typed date is ISO, so day and month cannot be swapped.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !parsePrintedDate(v, undefined))
    throw new ExpenseUsageError(`${flag} is YYYY-MM-DD`);
  return v;
}

function cents(v: string, flag: string): number {
  const c = typedToCents(v);
  if (c === undefined && /^\D*\d{1,3}[.,]\d{3}\D*$/.test(v))
    throw new ExpenseUsageError(
      `${flag} "${v}" can be read two ways: write ${v.replace(/\D/g, '')} for the whole number, or two decimals`,
    );
  if (c === undefined || c <= 0)
    throw new ExpenseUsageError(`${flag} "${v}" is not an amount (12, 12,30 and 12€ are)`);
  return c;
}

function categoryArg(v: string): ExpenseCategory {
  if (!(EXPENSE_CATEGORIES as readonly string[]).includes(v))
    throw new ExpenseUsageError(`category is one of ${EXPENSE_CATEGORIES.join(', ')}`);
  return v as ExpenseCategory;
}

/**
 * The rule flags, recomputed after a correction; other notes on the line are kept. Reimbursability is left exactly as
 * stored: the tool never decides it.
 */
function reRule(old: ExpenseLine, next: ExpenseLine): ExpenseLine {
  const was = applyRules({ category: old.category, description: old.description });
  const now = applyRules({ category: next.category, description: next.description });
  const kept = (old.reasons ?? []).filter((r) => !was.flags.includes(r));
  const reasons = [...now.flags, ...kept];
  const { reasons: _drop, ...rest } = next;
  return ExpenseLineSchema.parse({ ...rest, ...(reasons.length > 0 ? { reasons } : {}) });
}

function describeLine(l: ExpenseLine): string {
  const note = noReceiptNote(l);
  return `${l.date}  ${l.merchant}  "${l.description}"  ${CATEGORY_HEADINGS[l.category]}  ${centsToText(l.amountCents)} ${l.currency}  ${l.reimbursable ? 'reimbursable' : 'NOT reimbursable'}${note ? `  (${note})` : ''}`;
}

/** What is wrong, and what puts each kind right. */
function refusalText(eventId: string, refused: readonly string[]): string {
  const has = (words: string): boolean => refused.some((r) => r.includes(words));
  return [
    `Refused, ${String(refused.length)} thing(s) wrong:`,
    ...refused.map((r) => `  ${r}`),
    ...(has('no receipt, and no reason') || has("not in the event's folder")
      ? [
          `If there is no receipt to be had, say why, and it is shown with the line: npm run event -- expense ${eventId} set --at <n> --field no-receipt-reason --value "paid cash, no receipt issued"`,
        ]
      : []),
    ...(has('a receipt with no row')
      ? [
          `A receipt with no row: add it with "receipts", or, if it is a copy, move the file out of the event's receipts folder. Nothing here deletes it.`,
        ]
      : []),
  ].join('\n');
}

/**
 * `expense produce`: the report and its receipts, made and checked in memory; `handOver` stores them and records that
 * they wait. Without it (`--check`), nothing is written.
 */
export async function produceReportCommand(
  a: ReportInput,
  handOver?: (files: { form: Buffer; receipts?: Buffer }) => Promise<Handover>,
): Promise<number> {
  const r = prepareReport(a);
  for (const m of r.missing) console.log(`Left out of the form: ${m}`);
  if (!r.files) {
    console.error(refusalText(a.eventId, r.refusals));
    return 1;
  }
  r.rows.forEach(({ line: l, pages }, i) => {
    console.log(
      `${String(i + 1)}. ${l.date}  ${l.merchant}  "${pages ? formDescription(l, pages) : l.description}"  ${CATEGORY_HEADINGS[l.category]}  ${centsToText(l.amountCents)} ${l.currency}`,
    );
    const note = noReceiptNote(l);
    for (const f of [...(l.reasons ?? []), ...(note ? [note] : [])]) console.log(`     ! ${f}`);
  });
  const t = expenseTotals(a.lines);
  console.log(`REIMBURSABLE AMT. = ${centsToText(t.reimbursableCents)} ${t.currency ?? ''}`);
  if (!handOver) {
    console.log('It holds: every check passes. Nothing was written (--check).');
    return 0;
  }
  if (r.storeSignature) console.log(r.storeSignature());
  const h = await handOver(r.files);
  console.log(
    `Produced, to attach to the closing form:\n  ${[h.files?.form, h.files?.receipts].filter(Boolean).join('\n  ')}\nOnce it is attached: npm run event -- produced ${a.eventId} --what expense_report`,
  );
  return 0;
}

export async function expenseCommand(
  e: Event,
  a: ExpenseArgs,
  { admin, root, inbox: owners }: ExpenseDeps,
): Promise<number> {
  const lines = e.expenses ?? [];
  const lineAt = (): { at: number; line: ExpenseLine } => {
    const at = Number(a.at);
    const line = lines[at - 1];
    if (!Number.isInteger(at) || !line)
      throw new ExpenseUsageError('--at <n>: a line number from "expense <id>"');
    return { at, line };
  };
  switch (a.sub ?? 'list') {
    case 'list': {
      if (lines.length === 0) console.log('No expense lines yet (normal before the event).');
      lines.forEach((l, i) => {
        console.log(`${String(i + 1)}. ${describeLine(l)}`);
        for (const r of l.reasons ?? []) console.log(`     ${r}`);
        if (l.receipt) {
          console.log(
            `     receipt ${l.receipt.path} (${l.receipt.read}), printed total ${l.receipt.printedTotal}${l.receipt.merchant ? `, issued by ${l.receipt.merchant}` : ''}`,
          );
          printLines(l.receipt.lines);
        }
      });
      const t = expenseTotals(lines);
      const orphans = allOrphans(e._id, lines, owners ?? [], root);
      const own = orphans.filter((o) => o.where === 'event_folder');
      const inbox = orphans.filter((o) => o.where === 'inbox');
      const loose = orphans.filter((o) => o.where === 'inbox_no_event');
      if (own.length > 0) {
        console.log(
          `\nIn the receipts folder, referenced by NO line (not evidence for anything in the record):`,
        );
        for (const o of own) console.log(`  ${o.path}`);
      }
      if (inbox.length > 0) {
        console.log(`\nSent for this event, then cancelled or failed (in the inbox, not written):`);
        for (const o of inbox) console.log(`  ${o.path}`);
      }
      if (loose.length > 0) {
        console.log(`\nIn the inbox for no event (cancelled or failed before one was chosen):`);
        for (const o of loose) console.log(`  ${o.path}`);
      }
      console.log(
        `\nComputed: reimbursable ${centsToText(t.reimbursableCents)}, non-reimbursable ${centsToText(t.nonReimbursableCents)}; ${EXPENSE_CATEGORIES.map((c) => `${CATEGORY_HEADINGS[c]} ${centsToText(t.perCategoryCents[c])}`).join(', ')}`,
      );
      return 0;
    }
    case 'form': {
      const refused = reportRefusals(e._id, lines, root ?? process.cwd());
      if (refused.length > 0) {
        console.error(refusalText(e._id, refused));
        return 1;
      }
      console.log(renderExpenseForm(lines));
      return 0;
    }
    case 'check': {
      if (!a.form) throw new ExpenseUsageError('expense check needs --form <the filled .xlsx>');
      const at = receiptDraftPath(e._id, root ? { root } : {});
      const pending = existsSync(at.abs)
        ? pendingDraftLines(DraftFileSchema.parse(JSON.parse(readFileSync(at.abs, 'utf8'))), lines)
        : { lines: [], incomplete: 0 };
      const r = checkForm(readExpenseForm(readFileSync(a.form)), lines, pending.lines);
      console.log(
        `${basename(a.form)} against the record (${String(lines.length)} line(s))${existsSync(at.abs) ? ` and the draft not yet accepted (${String(pending.lines.length)} line(s)${pending.incomplete > 0 ? `; ${String(pending.incomplete)} row(s) with a missing field left out` : ''})` : ''}. Nothing is changed:`,
      );
      for (const f of r.findings) console.log(`  ${f}`);
      if (r.findings.length === 0) console.log('  they agree');
      return 0;
    }
    case 'accept': {
      const at = receiptDraftPath(e._id, root ? { root } : {});
      if (!existsSync(at.abs))
        throw new ExpenseUsageError(
          `no draft at ${at.rel}: run "receipts ${e._id} --dir <folder>" first`,
        );
      const draft = DraftFileSchema.parse(JSON.parse(readFileSync(at.abs, 'utf8')));
      if (draft.eventId !== e._id)
        throw new ExpenseUsageError(`the draft is for event ${draft.eventId}`);
      const added: ExpenseLine[] = [];
      for (const d of draft.receipts) {
        const name = basename(d.file);
        if (d.rows.length === 0) {
          console.log(`  ${name}: no rows (${d.flags.join('; ')})`);
          continue;
        }
        if (!existsSync(d.file) || sha256(d.file) !== d.sha256) {
          console.log(
            `  ${name}: SKIPPED, the file is gone or changed since the draft; run receipts again`,
          );
          continue;
        }
        const first = d.rows[0];
        if (
          first &&
          lines.some(
            (x) =>
              issuer(x) === (first.printedMerchant ?? first.merchant) &&
              x.date === first.date &&
              x.receipt?.printedTotal === d.printedTotal,
          )
        ) {
          console.log(`  ${name}: SKIPPED, already in the record`);
          continue;
        }
        const owner = basename(d.file, extname(d.file))
          .replace(/[^A-Za-z0-9_-]+/g, '_')
          .slice(0, 60);
        let stored: string | undefined;
        for (const [i, row] of d.rows.entries()) {
          stored ??= storeFile('receipts', e._id, owner, d.file, '.pdf', root ? { root } : {}).path;
          const r = rowToLine(d, row, stored);
          if ('missing' in r) {
            console.log(
              `  ${name} row ${String(i + 1)}: SKIPPED, no ${r.missing.join(', ')}: add it with "expense add"`,
            );
            continue;
          }
          added.push(r.line);
          console.log(`  + ${describeLine(r.line)}`);
        }
      }
      if (added.length > 0) {
        // Each new line's source is its receipt, under the event's own folder.
        const byPath: Record<string, WriteSource> = {};
        added.forEach((l, i) => {
          if (l.receipt)
            byPath[`expenses.${String(lines.length + i)}`] = {
              kind: 'receipt',
              path: l.receipt.path,
            };
        });
        await declareWrite(
          { via: 'receipt', source: { kind: 'typed', command: typedCommand() }, byPath },
          () => admin.patch(e._id, (ev) => ({ expenses: [...(ev.expenses ?? []), ...added] })),
        );
      }
      renameSync(
        at.abs,
        at.abs.replace(
          /draft\.json$/,
          `draft.accepted-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
        ),
      );
      console.log(
        `Written: ${String(added.length)} line(s). The draft is kept beside the receipts, marked accepted.`,
      );
      return 0;
    }
    case 'set': {
      const { at, line } = lineAt();
      const field = a.field;
      if (!field || !(SETTABLE as readonly string[]).includes(field) || a.value === undefined)
        throw new ExpenseUsageError(
          `expense set --at <n> --field ${SETTABLE.join('|')} --value "...". Reimbursability is not the tool's business: it is never set here`,
        );
      const v = a.value;
      if (field === 'no-receipt-reason' && hasReceiptFile(e._id, line, root ?? process.cwd()))
        throw new ExpenseUsageError(
          `line ${String(at)} has its receipt: there is nothing to explain`,
        );
      if (field === 'no-receipt-reason' && v.trim() === '')
        throw new ExpenseUsageError('--value is the reason, in words');
      const patch: Partial<ExpenseLine> =
        field === 'date'
          ? { date: isoDate(v, '--value') }
          : field === 'amount'
            ? { amountCents: cents(v, '--value') }
            : field === 'category'
              ? { category: categoryArg(v) }
              : field === 'currency'
                ? { currency: v.toUpperCase() }
                : field === 'no-receipt-reason'
                  ? { noReceiptReason: v }
                  : { [field]: v };
      const next = reRule(line, ExpenseLineSchema.parse({ ...line, ...patch }));
      await admin.patch(e._id, (ev) => ({
        expenses: (ev.expenses ?? []).map((x, i) => (i === at - 1 ? next : x)),
      }));
      console.log(`${String(at)}. ${describeLine(next)}`);
      for (const r of next.reasons ?? []) console.log(`     ${r}`);
      return 0;
    }
    case 'add': {
      if (!a.date || !a.merchant || !a.description || !a.amount || !a.category)
        throw new ExpenseUsageError(
          'expense add needs --date YYYY-MM-DD --merchant "as printed" --description "..." --amount 12,30 --category travel|food_beverage|other',
        );
      const noReceiptReason = a.noReceiptReason?.trim();
      if (!noReceiptReason)
        throw new ExpenseUsageError(
          'a line typed by hand has no receipt: say why with --no-receipt-reason "paid cash, no receipt issued". If there is one, send it to the bot or the page, or use "receipts", and the line is made from it',
        );
      const category = categoryArg(a.category);
      const rules = applyRules({ category, description: a.description });
      const reasons = rules.flags;
      const line = ExpenseLineSchema.parse({
        date: isoDate(a.date, '--date'),
        merchant: a.merchant,
        description: a.description,
        category,
        currency: (a.currency ?? 'EUR').toUpperCase(),
        amountCents: cents(a.amount, '--amount'),
        reimbursable: true,
        ...(reasons.length > 0 ? { reasons } : {}),
        noReceiptReason,
      });
      await admin.patch(e._id, (ev) => ({ expenses: [...(ev.expenses ?? []), line] }));
      console.log(`Added: ${describeLine(line)}`);
      for (const r of reasons) console.log(`     ${r}`);
      return 0;
    }
    case 'remove': {
      const { at, line } = lineAt();
      await admin.patch(e._id, (ev) => ({
        expenses: (ev.expenses ?? []).filter((_, i) => i !== at - 1),
      }));
      console.log(`Taken out: ${describeLine(line)}`);
      return 0;
    }
    default:
      throw new ExpenseUsageError(
        `expense: list, form, produce, check, accept, set, add or remove, not "${a.sub ?? ''}"`,
      );
  }
}

export { filePins, orphanReceipts };
