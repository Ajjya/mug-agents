import type { ExpenseCategory, ExpenseLine } from '../domain/event.schema.js';
import { findBankDetails } from '../privacy/bank-details.js';
import { decodeXml, readZipEntries } from './docx.js';
import { formDescription, readExpenseForm, type PageRange } from './expense-form.js';
import { centsToText } from './expense-rules.js';
import { rewriteZip } from './zip-write.js';

/**
 * The expense report as a FILE: the blank form filled in, never a workbook generated. Only the data cells are written
 * (the organiser's block, the dates, the rows, the signature's date) and the signature's image; every other part of
 * the package is copied as it is, so the layout, the merged cells, the hidden list and the logo are the form's own.
 *
 * A formula is never touched, but the RESULT kept beside it is: Excel recomputes on opening, a preview does not, and
 * would show the blank form's zeros under filled rows.
 */
export const TEMPLATE_PATH = 'reports/Non-Employee Expense Report - TEMPLATE.xlsx';
export const SIGNATURE_PATH = 'private/signature.png';

/** The form's lines: rows 11 to 22. The SUM range is the form's, so no row is ever inserted. */
const FIRST_ROW = 11;
export const FORM_LINES = 12;

const SHEET = 'xl/worksheets/sheet1.xml';
const STRINGS = 'xl/sharedStrings.xml';
const DRAWING = 'xl/drawings/drawing1.xml';
const DRAWING_RELS = 'xl/drawings/_rels/drawing1.xml.rels';
const SIGNATURE_PART = 'xl/media/signature.png';

const COLUMN: Record<ExpenseCategory, string> = { travel: 'E', food_beverage: 'F', other: 'G' };

/** The organiser, from config and never the record. Each is left out of the form when it is not set. */
export interface FormOrganiser {
  name?: string;
  email?: string;
  phone?: string;
  postalAddress?: string;
}

export interface FormFill {
  /** In the form's order (`inFormOrder`), each with its receipt's pages in the merged PDF. */
  rows: readonly { line: ExpenseLine; pages?: PageRange | undefined }[];
  organiser: FormOrganiser;
  /** The date beside the signature, an ISO day. */
  signedOn: string;
  /** A PNG. */
  signature?: Buffer;
}

export class ExpenseTemplateError extends Error {
  constructor(message: string) {
    super(`The blank form is not the one this fills: ${message}`);
    this.name = 'ExpenseTemplateError';
  }
}

/** ISO day -> Excel's day number, which has no order to misread. */
export const isoToSerial = (iso: string): number =>
  Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86_400_000);

const escapeXml = (s: string): string =>
  s
    // XML 1.0 has no way to write these.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

/** The sheet's cells and shared strings, edited in place. */
class Sheet {
  private readonly added: string[] = [];
  private readonly count: number;

  constructor(
    private xml: string,
    private strings: string,
  ) {
    this.count = [...strings.matchAll(/<si>/g)].length;
  }

  private cell(ref: string): { all: string; style: string; body: string; at: number } {
    const m = new RegExp(`<c r="${ref}"([^>]*?)(?:/>|>([\\s\\S]*?)</c>)`).exec(this.xml);
    if (!m) throw new ExpenseTemplateError(`it has no cell ${ref}`);
    return {
      all: m[0],
      style: / s="\d+"/.exec(m[1] ?? '')?.[0] ?? '',
      body: m[2] ?? '',
      at: m.index,
    };
  }

  private replace(c: { all: string; at: number }, by: string): void {
    this.xml = this.xml.slice(0, c.at) + by + this.xml.slice(c.at + c.all.length);
  }

  /** What the cell says; "" when empty. */
  text(ref: string): string {
    const v = /<v>([\s\S]*?)<\/v>/.exec(this.cell(ref).body)?.[1];
    if (v === undefined) return '';
    if (!/ t="s"/.test(this.cell(ref).all.split('>')[0] ?? '')) return v;
    const si = [...this.strings.matchAll(/<si>([\s\S]*?)<\/si>/g)][Number(v)]?.[1] ?? '';
    return [...si.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)]
      .map((t) => decodeXml(t[1] ?? ''))
      .join('')
      .trim();
  }

  /** A number, in the style of the cell itself or of `styleOf`. */
  number(ref: string, value: string, styleOf = ref): void {
    this.fill(ref, `<c r="${ref}"${this.cell(styleOf).style}><v>${value}</v></c>`);
  }

  string(ref: string, value: string): void {
    const i = this.count + this.added.length;
    this.added.push(`<si><t xml:space="preserve">${escapeXml(value)}</t></si>`);
    this.fill(ref, `<c r="${ref}"${this.cell(ref).style} t="s"><v>${String(i)}</v></c>`);
  }

  private fill(ref: string, by: string): void {
    const c = this.cell(ref);
    if (c.body.includes('<f') || this.text(ref) !== '')
      throw new ExpenseTemplateError(`${ref} is not an empty cell`);
    this.replace(c, by);
  }

  /** The result kept beside a formula. The formula itself stays, to the byte. */
  result(ref: string, value: string): void {
    const c = this.cell(ref);
    const f = /<f\b[^>]*?(?:\/>|>[\s\S]*?<\/f>)/.exec(c.body)?.[0];
    if (!f) throw new ExpenseTemplateError(`${ref} is not a formula`);
    this.replace(c, `<c r="${ref}"${c.style}>${f}<v>${value}</v></c>`);
  }

  parts(): [string, Buffer][] {
    const grown = (s: string, attr: string): string =>
      s.replace(new RegExp(`(<sst\\b[^>]*? ${attr}=")(\\d+)`), (_m, head: string, n: string) => {
        return `${head}${String(Number(n) + this.added.length)}`;
      });
    const strings = grown(grown(this.strings, 'count'), 'uniqueCount');
    const end = strings.lastIndexOf('</sst>');
    return [
      [SHEET, Buffer.from(this.xml, 'utf8')],
      [
        STRINGS,
        Buffer.from(strings.slice(0, end) + this.added.join('') + strings.slice(end), 'utf8'),
      ],
    ];
  }
}

/** The labels each written cell belongs to: another version of the form is refused, not filled in the wrong places. */
const LABELS: [string, RegExp][] = [
  ['B2', /^FULL NAME$/],
  ['B4', /^EMAIL ADDRESS$/],
  ['D4', /^PHONE NUMBER$/],
  ['B6', /^POSTAL ADDRESS$/],
  ['E7', /^From:$/],
  ['E8', /^To:$/],
  ['B9', /^EXPENSE DATE \(MM\/DD\/YY\)$/],
  ['C9', /^Merchant$/],
  ['D9', /^Expense Description$/],
  ['E9', /^Travel Costs$/],
  ['F9', /^Event Food & Beverages$/],
  ['G9', /^Other Expenses$/],
  ['H9', /^Currency$/],
  ['I9', /^TOTAL$/],
  ['E24', /^REIMBURSABLE AMT\. =$/],
  ['B31', /^Requester's Signature$/],
  ['F31', /^Date$/],
];

/** Where the signature sat in the original: over the "Requester's Signature" line. */
const signatureAnchor = (rid: string): string =>
  '<xdr:oneCellAnchor><xdr:from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>25</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>' +
  '<xdr:ext cx="2247900" cy="933450"/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="0" name="signature.png" title="Image"/>' +
  '<xdr:cNvPicPr preferRelativeResize="0"/></xdr:nvPicPr><xdr:blipFill>' +
  `<a:blip cstate="print" r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>` +
  '<xdr:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></xdr:spPr></xdr:pic>' +
  '<xdr:clientData fLocksWithSheet="0"/></xdr:oneCellAnchor>';

export function fillExpenseForm(template: Buffer, a: FormFill): Buffer {
  if (a.rows.length > FORM_LINES)
    throw new RangeError(`the form has ${String(FORM_LINES)} lines, not ${String(a.rows.length)}`);
  const entries = readZipEntries(template);
  const part = (name: string): string => {
    const b = entries.get(name);
    if (!b) throw new ExpenseTemplateError(`it has no ${name}`);
    return b.toString('utf8');
  };
  if ([SHEET, STRINGS].some((n) => findBankDetails(part(n)).length > 0))
    throw new ExpenseTemplateError('it has a bank detail in it');
  const s = new Sheet(part(SHEET), part(STRINGS));
  for (const [ref, label] of LABELS)
    if (!label.test(s.text(ref)))
      throw new ExpenseTemplateError(`${ref} says "${s.text(ref)}", not ${label.source}`);

  const o = a.organiser;
  if (o.name) s.string('B3', o.name);
  if (o.email) s.string('B5', o.email);
  if (o.phone) s.string('D5', o.phone);
  if (o.postalAddress) s.string('B7', o.postalAddress);

  const days = a.rows.map((r) => r.line.date).sort();
  if (days[0]) s.number('F7', String(isoToSerial(days[0])));
  const last = days.at(-1);
  if (last) s.number('F8', String(isoToSerial(last)));
  s.number('F26', String(isoToSerial(a.signedOn)));

  let total = 0;
  for (let i = 0; i < FORM_LINES; i++) {
    const row = a.rows[i];
    const n = String(FIRST_ROW + i);
    if (row) {
      const l = row.line;
      // Rows 17 to 22 of the form have another date format, or none: they are written in the first rows' MM/DD/YY.
      s.number(`B${n}`, String(isoToSerial(l.date)), `B${String(FIRST_ROW)}`);
      s.string(`C${n}`, l.merchant);
      s.string(`D${n}`, formDescription(l, row.pages));
      s.number(`${COLUMN[l.category]}${n}`, centsToText(l.amountCents));
      s.string(`H${n}`, l.currency);
      total += l.amountCents;
    }
    s.result(`I${n}`, row ? centsToText(row.line.amountCents) : '0');
  }
  s.result('I24', centsToText(total));

  const changes = new Map<string, Buffer>(s.parts());
  if (a.signature) {
    const rels = part(DRAWING_RELS);
    const drawing = part(DRAWING);
    if (entries.has(SIGNATURE_PART)) throw new ExpenseTemplateError('it already has a signature');
    if (!/Extension="png"/.test(part('[Content_Types].xml')))
      throw new ExpenseTemplateError('it does not declare PNG images');
    const used = [...rels.matchAll(/\bId="rId(\d+)"/g)].map((m) => Number(m[1]));
    const rid = `rId${String(Math.max(0, ...used) + 1)}`;
    const before = (xml: string, tag: string, add: string): Buffer => {
      const at = xml.lastIndexOf(tag);
      if (at < 0) throw new ExpenseTemplateError(`no ${tag} in its drawing`);
      return Buffer.from(xml.slice(0, at) + add + xml.slice(at), 'utf8');
    };
    changes.set(
      DRAWING_RELS,
      before(
        rels,
        '</Relationships>',
        `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/signature.png"/>`,
      ),
    );
    changes.set(DRAWING, before(drawing, '</xdr:wsDr>', signatureAnchor(rid)));
    changes.set(SIGNATURE_PART, a.signature);
  }
  return rewriteZip(template, changes);
}

/**
 * The filled file read back and compared with what it was filled from: every row, the dates, and the form's own total,
 * which adds up EVERY row. A line that is not reimbursable therefore makes that total wrong, and is refused here.
 */
export function workbookRefusals(xlsx: Buffer, a: FormFill): string[] {
  const form = readExpenseForm(xlsx);
  const got = [...form.rows, ...form.placeholders].sort((x, y) => x.row - y.row);
  const out: string[] = [];
  if (got.length !== a.rows.length)
    out.push(`the file has ${String(got.length)} rows, the record ${String(a.rows.length)}`);
  a.rows.forEach(({ line: l, pages }, i) => {
    const r = got[i];
    const wrong = [
      ...(r?.row === FIRST_ROW + i ? [] : ['place']),
      ...(r?.date === l.date ? [] : ['date']),
      ...(r?.merchant === l.merchant.trim() ? [] : ['merchant']),
      ...(r?.description === formDescription(l, pages).trim() ? [] : ['description']),
      ...(r?.category === l.category ? [] : ['category']),
      ...(r?.amountCents === l.amountCents ? [] : ['amount']),
      ...(r?.currency === l.currency ? [] : ['currency']),
    ];
    if (wrong.length > 0)
      out.push(`row ${String(FIRST_ROW + i)} of the file has another ${wrong.join(', ')}`);
  });
  const stated = Math.round(Number(form.reimbursable?.cell ?? NaN) * 100);
  const rows = got.reduce((n, r) => n + (r.amountCents ?? 0), 0);
  const owed = a.rows.reduce((n, r) => n + (r.line.reimbursable ? r.line.amountCents : 0), 0);
  if (rows !== stated)
    out.push(
      `the rows add up to ${centsToText(rows)}, the file's total says ${centsToText(stated)}`,
    );
  if (stated !== owed)
    out.push(
      `the form's REIMBURSABLE AMT. adds up every row, ${centsToText(stated)}, and ${centsToText(owed)} is reimbursable: a line that is not cannot be on this form`,
    );
  return out;
}
