import type { ExpenseCategory, ExpenseLine, ShownFact } from '../domain/event.schema.js';
import { decodeXml, readZipEntries } from './docx.js';
import { noReceiptNote } from './expense-guards.js';
import {
  CATEGORY_HEADINGS,
  centsToText,
  expenseTotals,
  formDate,
  parsePrintedDate,
  printedToCents,
} from './expense-rules.js';

/**
 * M5: the non-employee expense report, "MUG (Same currency) - FY27", read IN CODE (no model) to CHECK the record
 * against it, and rendered from the record when the form is produced. The record's lines come from confirmed
 * receipts; nothing is imported from a form. In particular:
 *  - the template's own sample rows (TELEPIZZA 300 and BOLT 20, dated 1 January) are DETECTED and reported;
 *  - a form date is what the cell holds. A date cell is a day number, so "04/11/26" typed into the "MM/DD/YY" column
 *    is 11 April, and the check says so beside the receipt's date; it is never re-read in another order.
 *
 * Only the expense rows (from the "EXPENSE DATE (MM/DD/YY)" heading down to the totals) are read: the organiser's
 * constant details at the top of the sheet are config, not per event.
 */

export interface FormRow {
  /** The spreadsheet row number. */
  row: number;
  /** ISO day, from the cell as stored. */
  date: string | undefined;
  /** The cell as written, for the report. */
  dateCell: string;
  merchant: string;
  description: string;
  category: ExpenseCategory | undefined;
  amountCents: number | undefined;
  currency: string;
}

/** A single cell the check reads beside its label: as written, and as a date or an amount when it is one. */
export interface FormCell {
  /** The cell's reference ("F7"), or the label's when the value cell is empty. */
  ref: string;
  /** As stored; "" when empty. */
  cell: string;
}

export interface FormReading {
  rows: FormRow[];
  /** The template's sample rows: reported, never imported. */
  placeholders: FormRow[];
  /** "EXPENSE DATES" From: and To:, and the date beside the requester's signature. */
  from?: FormCell;
  to?: FormCell;
  signed?: FormCell;
  /** The form's own two totals, as filled in. */
  nonReimbursable?: FormCell;
  reimbursable?: FormCell;
}

/** The rows the blank template ships with. Matched on merchant, description and amount, not on the date alone. */
export const TEMPLATE_PLACEHOLDERS = [
  { merchant: 'TELEPIZZA', description: 'PIZZAS', amountCents: 30000 },
  { merchant: 'BOLT', description: 'TAXI TO THE VENUE', amountCents: 2000 },
] as const;

export function isPlaceholder(
  r: Pick<FormRow, 'merchant' | 'description' | 'amountCents'>,
): boolean {
  return TEMPLATE_PLACEHOLDERS.some(
    (p) =>
      p.merchant === r.merchant.trim().toUpperCase() &&
      p.description === r.description.trim().toUpperCase() &&
      p.amountCents === r.amountCents,
  );
}

/** Excel's day number (1900 system) -> ISO day. */
export function serialToIso(serial: number): string {
  return new Date(Date.UTC(1899, 11, 30) + Math.round(serial) * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

type Cells = Map<string, string>;

function sharedStrings(xml: string | undefined): string[] {
  if (!xml) return [];
  return [...xml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    [...(m[1] ?? '').matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)]
      .map((t) => decodeXml(t[1] ?? ''))
      .join(''),
  );
}

function cellsOf(sheetXml: string, strings: readonly string[]): Cells {
  const cells: Cells = new Map();
  for (const m of sheetXml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const attrs = m[1] ?? '';
    const ref = /\br="([A-Z]+\d+)"/.exec(attrs)?.[1];
    const v = /<v>([\s\S]*?)<\/v>/.exec(m[2] ?? '')?.[1];
    const inline = /<is>[\s\S]*?<t[^>]*>([\s\S]*?)<\/t>/.exec(m[2] ?? '')?.[1];
    if (!ref || (v === undefined && inline === undefined)) continue;
    const type = /\bt="(\w+)"/.exec(attrs)?.[1];
    cells.set(ref, type === 's' ? (strings[Number(v)] ?? '') : decodeXml(inline ?? v ?? ''));
  }
  return cells;
}

const CATEGORY_COLUMNS: [string, ExpenseCategory][] = [
  ['E', 'travel'],
  ['F', 'food_beverage'],
  ['G', 'other'],
];

const colNo = (ref: string): number =>
  (/^[A-Z]+/.exec(ref)?.[0] ?? '')
    .split('') // A-Z only: one code unit each
    .reduce((a, c) => a * 26 + c.charCodeAt(0) - 64, 0);
const rowNo = (ref: string): number => Number(/\d+$/.exec(ref)?.[0]);
const colName = (n: number): string =>
  n <= 0 ? '' : colName(Math.floor((n - 1) / 26)) + String.fromCharCode(65 + ((n - 1) % 26));

/** The value beside a label: the first filled cell to its right on the same row, or the label's own ref when none. */
function besideLabel(cells: Cells, label: RegExp, last = false): FormCell | undefined {
  const at = [...cells.entries()].find(([, v]) => label.test(v.trim()))?.[0];
  if (!at) return undefined;
  const r = rowNo(at);
  const right: FormCell[] = [];
  for (let c = colNo(at) + 1; c <= colNo(at) + 8; c++) {
    const ref = `${colName(c)}${String(r)}`;
    const v = (cells.get(ref) ?? '').trim();
    if (v !== '') right.push({ ref, cell: v });
  }
  return (last ? right.at(-1) : right[0]) ?? { ref: at, cell: '' };
}

/** The value above a label in its column (a signature line's "Date" sits under the date written on the line). */
function aboveLabel(cells: Cells, label: RegExp): FormCell | undefined {
  const at = [...cells.entries()].find(([, v]) => label.test(v.trim()))?.[0];
  if (!at) return undefined;
  for (let r = rowNo(at) - 1; r >= rowNo(at) - 6 && r > 0; r--) {
    const ref = `${/^[A-Z]+/.exec(at)?.[0] ?? ''}${String(r)}`;
    const v = (cells.get(ref) ?? '').trim();
    if (v !== '') return { ref, cell: v };
  }
  return { ref: at, cell: '' };
}

/** A form date cell -> ISO: a day number as stored, else read in the form's declared order, MM/DD/YY. */
export function formCellDate(cell: string): string | undefined {
  if (cell === '') return undefined;
  if (/^\d+(?:\.0+)?$/.test(cell)) return serialToIso(Number(cell));
  return parsePrintedDate(cell, 'mdy');
}

/** A form amount cell -> cents. A number as stored ("14.1"), or a printed amount. */
export function formCellCents(cell: string): number | undefined {
  if (cell === '') return undefined;
  const n = Number(cell);
  return Number.isFinite(n) ? Math.round(n * 100) : printedToCents(cell);
}

/** Reads the expense rows of the form (.xlsx). */
export function readExpenseForm(buf: Buffer): FormReading {
  const zip = readZipEntries(buf);
  const sheet = zip.get('xl/worksheets/sheet1.xml')?.toString('utf8');
  if (!sheet) throw new Error('not the expense form: no first sheet');
  const cells = cellsOf(sheet, sharedStrings(zip.get('xl/sharedStrings.xml')?.toString('utf8')));
  const heading = [...cells.entries()].find(([, v]) =>
    /^EXPENSE DATE \(MM\/DD\/YY\)$/i.test(v.trim()),
  );
  if (!heading)
    throw new Error('not the "(Same currency)" expense form: no "EXPENSE DATE (MM/DD/YY)" heading');
  const first = Number(/\d+/.exec(heading[0])?.[0]) + 2; // the heading, then the row of the form's rules
  const rows: FormRow[] = [];
  for (let r = first; r < first + 40; r++) {
    const get = (col: string): string => (cells.get(`${col}${String(r)}`) ?? '').trim();
    if (/REIMBURSABLE/i.test(get('E'))) break;
    const merchant = get('C');
    const description = get('D');
    const amounts = CATEGORY_COLUMNS.map(([col, cat]) => [cat, get(col)] as const).filter(
      ([, v]) => v !== '',
    );
    if (merchant === '' && description === '' && amounts.length === 0) continue;
    const dateCell = get('B');
    const date = formCellDate(dateCell);
    const [cat, amount] = amounts[0] ?? [undefined, ''];
    const n = Number(amount);
    rows.push({
      row: r,
      date,
      dateCell,
      merchant,
      description,
      category: amounts.length === 1 ? cat : undefined,
      amountCents: amount !== '' && Number.isFinite(n) ? Math.round(n * 100) : undefined,
      currency: get('H'),
    });
  }
  const opt = <K extends string>(k: K, v: FormCell | undefined): Partial<Record<K, FormCell>> =>
    v ? ({ [k]: v } as Record<K, FormCell>) : {};
  return {
    rows: rows.filter((r) => !isPlaceholder(r)),
    placeholders: rows.filter((r) => isPlaceholder(r)),
    ...opt('from', besideLabel(cells, /^From:?$/i)),
    ...opt('to', besideLabel(cells, /^To:?$/i)),
    ...opt('signed', aboveLabel(cells, /^Date$/)),
    ...opt('nonReimbursable', besideLabel(cells, /^NON-REIMBURSABLE\s*=?$/i, true)),
    ...opt('reimbursable', besideLabel(cells, /^REIMBURSABLE AMT\.?\s*=?$/i, true)),
  };
}

// ---- the check: the record against a filled form --------------------------------------------------------

export interface FormCheck {
  /** Each finding, one line, for the organiser. */
  findings: string[];
  /** Form rows matched to receipt lines (by amount). */
  matched: { row: FormRow; line: ExpenseLine }[];
}

/** A receipt line the form is checked against, and where it is: the record, or the draft not yet accepted. */
interface Source {
  line: ExpenseLine;
  from: 'record' | 'draft';
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
/** ISO day -> "4 November 2026": no order to misread. */
export function longDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  return `${String(d)} ${MONTHS[(m ?? 1) - 1] ?? '?'} ${String(y)}`;
}

/** The same day with day and month exchanged, when that is a date: what "04/11" means read in the other order. */
function swapped(iso: string): string | undefined {
  const [y, m, d] = iso.split('-');
  if (!y || !m || !d || m === d) return undefined;
  const dt = new Date(Date.UTC(Number(y), Number(d) - 1, Number(m)));
  if (dt.getUTCMonth() !== Number(d) - 1) return undefined;
  return dt.toISOString().slice(0, 10);
}

/** "11 April 2026 (2026-04-11)", and why when it is the receipt's day with day and month exchanged. */
function dateFinding(
  where: string,
  cell: string,
  formIso: string | undefined,
  receipt: string,
): string {
  const said =
    formIso === undefined
      ? `the cell "${cell}" is not a date`
      : `the form says ${longDate(formIso)} (${formIso})`;
  const why =
    formIso !== undefined && swapped(formIso) === receipt
      ? `: day and month exchanged. "${receipt.slice(8, 10)}/${receipt.slice(5, 7)}" was typed into a MM/DD/YY field; ${longDate(receipt)} is ${formDate(receipt)}`
      : '';
  return `${where}: ${said}, the receipt ${longDate(receipt)} (${receipt})${why}`;
}

const norm = (x: string): string => x.trim().replace(/\s+/g, ' ').toLowerCase();

const sourceWords = (s: Source): string =>
  `${s.from === 'draft' ? 'the draft' : 'the record'}${s.line.receipt?.read === 'ocr' ? ', read by OCR' : ''}`;

/**
 * Compares a filled form with what the receipts say: the record's lines, and the draft's rows not yet accepted. Reports,
 * never picks: a merchant spelled otherwise, a date read in the other order (rows, From/To, the signature), a line the
 * receipts split in two, a column, a description, and the form's two totals against the totals computed from the
 * receipts. Nothing is changed.
 */
export function checkForm(
  form: FormReading,
  lines: readonly ExpenseLine[],
  draft: readonly ExpenseLine[] = [],
): FormCheck {
  const findings: string[] = [];
  const matched: FormCheck['matched'] = [];
  const sources: Source[] = [
    ...lines.map((line) => ({ line, from: 'record' as const })),
    ...draft.map((line) => ({ line, from: 'draft' as const })),
  ];
  for (const p of form.placeholders)
    findings.push(
      `row ${String(p.row)}: the template's sample row (${p.merchant}, ${p.description}, ${centsToText(p.amountCents ?? 0)}, dated ${p.date ?? p.dateCell}): reported, never imported`,
    );
  const unused = new Set(sources.map((_, i) => i));
  for (const row of form.rows) {
    const at = `row ${String(row.row)}`;
    const i = [...unused].find((k) => sources[k]?.line.amountCents === row.amountCents);
    let parts: Source[];
    if (i !== undefined) {
      unused.delete(i);
      const src = sources[i];
      if (!src) continue;
      parts = [src];
      matched.push({ row, line: src.line });
    } else {
      const ks = splitPartsFor(row, sources, unused);
      if (!ks) {
        findings.push(
          `${at}: ${row.merchant} ${row.amountCents === undefined ? '(no amount)' : centsToText(row.amountCents)}: no receipt line in the record or the draft has this amount`,
        );
        continue;
      }
      for (const k of ks) unused.delete(k);
      parts = ks.map((k) => sources[k]).filter((x): x is Source => x !== undefined);
      findings.push(
        `${at}: ${row.merchant} ${centsToText(row.amountCents ?? 0)} "${row.description}" is ONE line on the form, with no split; ${parts[0] ? sourceWords(parts[0]) : 'the record'} splits the receipt into ${parts
          .map(
            (x) =>
              `${centsToText(x.line.amountCents)} ${x.line.reimbursable ? 'reimbursable' : 'NOT reimbursable'} ("${x.line.description}"${x.line.reimbursable || !x.line.reasons?.[0] ? '' : `: ${x.line.reasons[0]}`})`,
          )
          .join(' and ')}`,
      );
    }
    const first = parts[0];
    if (!first) continue;
    const l = first.line;
    if (norm(row.merchant) !== norm(l.merchant))
      findings.push(
        `${at}: merchant "${row.merchant}" on the form, "${l.merchant}" in ${sourceWords(first)}${l.receipt?.merchant ? ` (printed issuer "${l.receipt.merchant}")` : ''}`,
      );
    if (row.date !== l.date) findings.push(dateFinding(at, row.dateCell, row.date, l.date));
    if (row.category && row.category !== l.category)
      findings.push(
        `${at}: under "${CATEGORY_HEADINGS[row.category]}" on the form, "${CATEGORY_HEADINGS[l.category]}" in ${sourceWords(first)}`,
      );
    // A PHRASE of the template's, never one common word: "PIZZAS" is anyone's wording, "TAXI TO THE VENUE" is the sample's.
    const sample = TEMPLATE_PLACEHOLDERS.find(
      (p) =>
        p.description.trim().split(/\s+/).length > 1 &&
        norm(p.description) === norm(row.description),
    );
    if (sample)
      findings.push(
        `${at}: description "${row.description}" is the blank template's sample wording, word for word (its sample row: ${sample.merchant}, ${sample.description}, ${centsToText(sample.amountCents)})`,
      );
    if (parts.length === 1 && norm(withoutPages(row.description)) !== norm(l.description))
      findings.push(
        `${at}: description "${row.description}" on the form, "${l.description}" in ${sourceWords(first)}`,
      );
    if (row.currency !== '' && row.currency !== l.currency)
      findings.push(`${at}: currency "${row.currency}" on the form, ${l.currency} on the receipt`);
  }
  for (const k of unused) {
    const s = sources[k];
    if (s)
      findings.push(
        `in ${sourceWords(s)}, not on the form: ${s.line.merchant} ${centsToText(s.line.amountCents)} "${s.line.description}"`,
      );
  }

  // EXPENSE DATES, From: and To:, against the receipts' first and last day; the signature date against the last.
  const days = sources.map((x) => x.line.date).sort();
  const firstDay = days[0];
  const lastDay = days.at(-1);
  for (const [name, cell, want] of [
    ['From:', form.from, firstDay],
    ['To:', form.to, lastDay],
  ] as const) {
    if (!cell || !want) continue;
    const got = formCellDate(cell.cell);
    if (got !== want)
      findings.push(
        dateFinding(`"EXPENSE DATES" ${name} (${cell.ref})`, cell.cell, got, want).replace(
          'the receipt',
          name === 'From:' ? 'the first receipt' : 'the last receipt',
        ),
      );
  }
  if (form.signed && lastDay) {
    const got = formCellDate(form.signed.cell);
    const other = got === undefined ? undefined : swapped(got);
    if (got !== undefined && got < lastDay)
      findings.push(
        `the date beside the signature (${form.signed.ref}) is ${longDate(got)} (${got}), before the last receipt, ${longDate(lastDay)}${other !== undefined && other >= lastDay ? `; read the other way it is ${longDate(other)}` : ''}`,
      );
  }

  // The form's two totals, as filled in, against the totals computed from the receipts.
  const t = expenseTotals(sources.map((x) => x.line));
  for (const [name, cell, want] of [
    ['NON-REIMBURSABLE', form.nonReimbursable, t.nonReimbursableCents],
    ['REIMBURSABLE AMT.', form.reimbursable, t.reimbursableCents],
  ] as const) {
    if (!cell) continue;
    const got = formCellCents(cell.cell);
    if ((got ?? 0) !== want)
      findings.push(
        `${name} (${cell.ref}): the form says ${cell.cell === '' ? 'nothing (empty)' : centsToText(got ?? 0)}, the receipts ${centsToText(want)}`,
      );
  }
  const formTotal = form.rows.reduce((a, r) => a + (r.amountCents ?? 0), 0);
  const all = t.reimbursableCents + t.nonReimbursableCents;
  if (formTotal !== all)
    findings.push(
      `total: the form's lines add up to ${centsToText(formTotal)}, the receipts' to ${centsToText(all)}`,
    );
  return { findings, matched };
}

function splitPartsFor(
  row: FormRow,
  sources: readonly Source[],
  unused: Set<number>,
): number[] | undefined {
  const free = [...unused];
  for (const a of free)
    for (const b of free) {
      const la = sources[a]?.line;
      const lb = sources[b]?.line;
      if (a >= b || !la || !lb) continue;
      if (
        la.receipt &&
        lb.receipt &&
        la.receipt.path === lb.receipt.path &&
        la.amountCents + lb.amountCents === row.amountCents
      )
        return [a, b];
    }
  return undefined;
}

// ---- the form, produced from the record -----------------------------------------------------------------

/** The form's rows: in receipt date order; the same day in the record's order. */
export const inFormOrder = (lines: readonly ExpenseLine[]): ExpenseLine[] =>
  [...lines].sort((a, b) => a.date.localeCompare(b.date));

/** What the report shows, row by row: kept with a produced one, so a line corrected afterwards makes it stale. */
export const reportFacts = (lines: readonly ExpenseLine[]): ShownFact[] =>
  inFormOrder(lines).map((l, i) => ({
    key: `row.${String(i + 1)}`,
    label: `row ${String(i + 1)}`,
    value: [
      l.date,
      l.merchant,
      l.description,
      CATEGORY_HEADINGS[l.category],
      `${centsToText(l.amountCents)} ${l.currency}`,
      l.receipt?.path ?? l.noReceiptReason ?? 'no receipt',
    ].join(', '),
  }));

/** A receipt's pages in the merged PDF, 1-based. */
export interface PageRange {
  from: number;
  to: number;
}

/**
 * The description as the file shows it, with the page of its receipt, or that there is none: "taxi (p. 3-4)". The form
 * has no column for either.
 */
export function formDescription(l: ExpenseLine, pages?: PageRange): string {
  if (!pages) return `${l.description} (no receipt: ${l.noReceiptReason ?? 'no reason recorded'})`;
  const { from, to } = pages;
  return `${l.description} (p. ${String(from)}${to > from ? `-${String(to)}` : ''})`;
}
const withoutPages = (description: string): string =>
  description.replace(/ \((?:p\. \d+(?:-\d+)?|no receipt: .*)\)$/, '');

/**
 * The record as the form's rows: "EXPENSE DATE (MM/DD/YY)", Merchant, Expense Description, the three category
 * columns, Currency, TOTAL; then the two computed totals. MM/DD/YY exists only here, where the form is produced.
 */
export function renderExpenseForm(recorded: readonly ExpenseLine[]): string {
  const lines = inFormOrder(recorded);
  const head = [
    'EXPENSE DATE (MM/DD/YY)',
    'Merchant',
    'Expense Description',
    CATEGORY_HEADINGS.travel,
    CATEGORY_HEADINGS.food_beverage,
    CATEGORY_HEADINGS.other,
    'Currency',
    'TOTAL',
  ];
  const rows = lines.map((l) => [
    formDate(l.date),
    l.merchant,
    l.description,
    l.category === 'travel' ? centsToText(l.amountCents) : '',
    l.category === 'food_beverage' ? centsToText(l.amountCents) : '',
    l.category === 'other' ? centsToText(l.amountCents) : '',
    l.currency,
    centsToText(l.amountCents),
  ]);
  const t = expenseTotals(lines);
  const out = [head.join(' | '), ...rows.map((r) => r.join(' | '))];
  out.push('');
  out.push(`NON-REIMBURSABLE = ${centsToText(t.nonReimbursableCents)} ${t.currency ?? ''}`.trim());
  out.push(`REIMBURSABLE AMT. = ${centsToText(t.reimbursableCents)} ${t.currency ?? ''}`.trim());
  if (t.mixedCurrencies)
    out.push('MORE THAN ONE CURRENCY: the form is "Same currency"; these totals are not valid.');
  for (const l of lines.filter((x) => !x.reimbursable))
    out.push(
      `  not reimbursable: ${l.merchant} ${centsToText(l.amountCents)}: ${(l.reasons ?? []).join('; ')}`,
    );
  for (const l of lines) {
    const note = noReceiptNote(l);
    if (note) out.push(`  ${l.merchant} ${centsToText(l.amountCents)}: ${note}`);
  }
  return out.join('\n');
}

/** For tests and the CLI: a printed amount that must be read, or a clear error. */
export function mustCents(printed: string): number {
  const c = printedToCents(printed);
  if (c === undefined) throw new Error(`"${printed}" is not a printed amount`);
  return c;
}
