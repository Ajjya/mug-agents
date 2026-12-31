import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  HandoverSchema,
  ExpenseLineSchema,
  type ExpenseLine,
} from '../../src/domain/event.schema.js';
import { readZipEntries } from '../../src/events/docx.js';
import { checkForm, readExpenseForm } from '../../src/events/expense-form.js';
import { pageOrderRefusals } from '../../src/events/expense-guards.js';
import { prepareReport, type ReportInput } from '../../src/events/expense-produce.js';
import {
  SIGNATURE_PATH,
  TEMPLATE_PATH,
  fillExpenseForm,
  isoToSerial,
  workbookRefusals,
} from '../../src/events/expense-workbook.js';
import {
  formulaResults,
  libreOffice,
  recalculationRefusals,
} from '../../src/events/expense-recalc.js';
import { mergeReceipts, type MergeReceipts } from '../../src/events/receipt-pdf.js';
import { eventWork, renderWork } from '../../src/events/work-list.js';
import { rewriteZip } from '../../src/events/zip-write.js';
import { buildIntake, seed } from '../support/intake-harness.js';
import { loadRecordContext } from '../../src/events/record-context.js';
import { readiness, renderReadiness } from '../../src/events/readiness.js';

// The tracked blank form, and fictional receipts and people throughout.
const TEMPLATE = readFileSync(TEMPLATE_PATH);
const EVENT = 'eeeeeeeeeeeeeeeeeeeeeee1';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);
const ORGANISER = {
  name: 'Sample <Organiser> & Co',
  email: 'organiser@example.org',
  phone: '+000 000 000',
  postalAddress: 'Rua Exemplo 1, 0000-000 Lisboa',
};
const SHEET = 'xl/worksheets/sheet1.xml';
const SOFFICE = '/Applications/LibreOffice.app/Contents/MacOS/soffice';
const text = (zip: Buffer, name: string): string =>
  readZipEntries(zip).get(name)?.toString('utf8') ?? '';

/** A PDF of plain pages, each with one line of large text. */
function pdf(...pages: string[]): Buffer {
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    `<</Type/Pages/Count ${String(pages.length)}/Kids[${pages.map((_, i) => `${String(4 + i * 2)} 0 R`).join(' ')}]>>`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
    ...pages.flatMap((t, i) => {
      const s = `BT /F 60 Tf 40 500 Td (${t}) Tj ET`;
      return [
        `<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</Font<</F 3 0 R>>>>/Contents ${String(5 + i * 2)} 0 R>>`,
        `<</Length ${String(s.length)}>>stream\n${s}\nendstream`,
      ];
    }),
  ];
  let out = '%PDF-1.4\n';
  const at = objects.map((o, i) => {
    const start = out.length;
    out += `${String(i + 1)} 0 obj${o}endobj\n`;
    return start;
  });
  const xref = out.length;
  out += `xref\n0 ${String(at.length + 1)}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Size ${String(at.length + 1)}/Root 1 0 R>>\nstartxref\n${String(xref)}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

const receiptPath = (name: string, eventId = EVENT): string =>
  `private/events/${eventId}/receipts/${name}`;
function line(over: Partial<ExpenseLine> & { file?: string } = {}): ExpenseLine {
  const { file, ...rest } = over;
  return ExpenseLineSchema.parse({
    date: '2027-03-04',
    merchant: 'SAMPLE MERCADO S.A.',
    description: 'snacks',
    category: 'food_beverage',
    currency: 'EUR',
    amountCents: 1010,
    reimbursable: true,
    ...(file
      ? {
          receipt: {
            path: receiptPath(file),
            lines: [],
            printedTotal: '10,10',
            read: 'text_layer',
          },
        }
      : {}),
    ...rest,
  });
}

/** A repository with the blank form, a signature, and these receipts. */
function repo(files: Record<string, Buffer> = {}, signature: Buffer | null = PNG): string {
  const root = mkdtempSync(join(tmpdir(), 'expense-produce-'));
  mkdirSync(join(root, dirname(TEMPLATE_PATH)), { recursive: true });
  copyFileSync(TEMPLATE_PATH, join(root, TEMPLATE_PATH));
  mkdirSync(join(root, receiptPath('')), { recursive: true });
  if (signature) writeFileSync(join(root, SIGNATURE_PATH), signature);
  for (const [n, b] of Object.entries(files)) writeFileSync(join(root, receiptPath(n)), b);
  return root;
}

/** One page per receipt, drawn as its path. */
const fakeMerge: MergeReceipts = (paths) => {
  const drawn = paths.map((_, i) => Buffer.alloc(100, i * 50));
  return {
    pdf: Buffer.from('%PDF-'),
    pages: paths.map((_, i) => ({ from: i + 1, to: i + 1 })),
    sources: drawn.map((d) => [d]),
    merged: drawn,
  };
};
/** What LibreOffice would return for the forms here: the sums, from the cells. */
const fakeRecalculate = (xlsx: Buffer): Buffer => {
  const sheet = text(xlsx, SHEET);
  const value = (ref: string): number =>
    Number(new RegExp(`<c r="${ref}"[^>/]*><v>([^<]*)`).exec(sheet)?.[1] ?? 0);
  const sums = Array.from({ length: 12 }, (_, i) =>
    ['E', 'F', 'G'].reduce((n, c) => n + value(`${c}${String(11 + i)}`), 0),
  );
  const out = sheet.replace(
    /(<c r="I(\d+)"[^>]*>(?:<f[^>]*\/>|<f.*?<\/f>))<v>[^<]*/g,
    (_all, head: string, row: string) =>
      `${head}<v>${String(row === '24' ? sums.reduce((a, b) => a + b, 0) : sums[Number(row) - 11])}`,
  );
  return rewriteZip(xlsx, new Map([[SHEET, Buffer.from(out)]]));
};
const input = (
  lines: ExpenseLine[],
  root: string,
  over: Partial<ReportInput> = {},
): ReportInput => ({
  eventId: EVENT,
  lines,
  organiser: ORGANISER,
  signedOn: '2027-03-20',
  root,
  recalculate: fakeRecalculate,
  merge: fakeMerge,
  ...over,
});

describe('the tracked blank form holds nothing of anyone', () => {
  it('no name, no amount left beside a formula, no metadata, no filled cell, no signature', () => {
    const parts = readZipEntries(TEMPLATE);
    expect([...parts.keys()].filter((n) => /media|metadata/.test(n))).toEqual([
      'xl/media/image1.png',
    ]);
    expect(text(TEMPLATE, 'docProps/core.xml')).not.toMatch(/creator|lastModifiedBy/);
    // Everything the sheet holds is a label (a shared string), or a formula with the result 0.
    const cells = [
      ...text(TEMPLATE, SHEET).matchAll(/<c r="(\w+)"((?:[^>/]|\/(?!>))*)>(.*?)<\/c>/g),
    ];
    const values = cells.filter((m) => !/ t="s"/.test(m[2] ?? ''));
    expect(values.map((m) => m[1])).toEqual([
      ...Array.from({ length: 12 }, (_, i) => `I${String(11 + i)}`),
      'I24',
    ]);
    for (const m of values) expect(m[3]).toMatch(/<\/?f\b.*<v>0<\/v>$/);
    for (const ref of ['B3', 'B5', 'D5', 'B7', 'F7', 'F8', 'F26'])
      expect(text(TEMPLATE, SHEET)).toMatch(new RegExp(`<c r="${ref}"[^>]*/>`));
  });
});

describe('rewriting the package', () => {
  it('replaces, adds and leaves out; every other entry keeps its bytes, and other tools can read it', () => {
    const out = rewriteZip(
      TEMPLATE,
      new Map([
        [SHEET, Buffer.from('<x/>')],
        ['new/part.bin', PNG],
        ['docProps/core.xml', null],
      ]),
    );
    const was = readZipEntries(TEMPLATE);
    const is = readZipEntries(out);
    expect(is.get(SHEET)?.toString()).toBe('<x/>');
    expect(is.get('new/part.bin')).toEqual(PNG);
    expect(is.has('docProps/core.xml')).toBe(false);
    for (const [n, b] of was)
      if (n !== SHEET && n !== 'docProps/core.xml') expect(is.get(n), n).toEqual(b);
    const file = join(mkdtempSync(join(tmpdir(), 'zip-')), 'a.zip');
    writeFileSync(file, out);
    const r = spawnSync('unzip', ['-t', file], { encoding: 'utf8' });
    if (!r.error) expect(r.stdout).toContain('No errors detected');
  });
});

describe('the form, filled in', () => {
  const rows = [
    { line: line({ file: 'a.pdf' }), pages: { from: 1, to: 1 } },
    {
      line: line({
        file: 'b.pdf',
        date: '2027-03-05',
        category: 'travel',
        merchant: 'Bolt',
        description: 'taxi',
        amountCents: 1250,
      }),
      pages: { from: 2, to: 3 },
    },
    { line: line({ date: '2027-03-06', category: 'other', noReceiptReason: 'paid cash' }) },
  ];
  const fill = { rows, organiser: ORGANISER, signedOn: '2027-03-20', signature: PNG };
  const out = fillExpenseForm(TEMPLATE, fill);

  it('reads back as the record: rows, dates, total; and the check agrees with it', () => {
    const f = readExpenseForm(out);
    expect(
      f.rows.map((r) => [
        r.row,
        r.date,
        r.merchant,
        r.description,
        r.category,
        r.amountCents,
        r.currency,
      ]),
    ).toEqual([
      [11, '2027-03-04', 'SAMPLE MERCADO S.A.', 'snacks (p. 1)', 'food_beverage', 1010, 'EUR'],
      [12, '2027-03-05', 'Bolt', 'taxi (p. 2-3)', 'travel', 1250, 'EUR'],
      [
        13,
        '2027-03-06',
        'SAMPLE MERCADO S.A.',
        'snacks (no receipt: paid cash)',
        'other',
        1010,
        'EUR',
      ],
    ]);
    expect(f.reimbursable?.cell).toBe('32.70');
    expect(f.from?.cell).toBe(String(isoToSerial('2027-03-04')));
    expect(f.to?.cell).toBe(String(isoToSerial('2027-03-06')));
    expect(f.signed?.cell).toBe(String(isoToSerial('2027-03-20')));
    expect(
      checkForm(
        f,
        rows.map((r) => r.line),
      ).findings,
    ).toEqual([]);
    expect(workbookRefusals(out, fill)).toEqual([]);
  });

  it("the organiser is written and escaped; formulas and every untouched part are the form's", () => {
    expect(text(out, 'xl/sharedStrings.xml')).toContain('Sample &lt;Organiser&gt; &amp; Co');
    expect(text(out, 'xl/sharedStrings.xml')).toContain(ORGANISER.postalAddress);
    const formulas = (z: Buffer): string[] =>
      [...text(z, SHEET).matchAll(/<f\b[^>]*?(?:\/>|>.*?<\/f>)/g)].map((m) => m[0]);
    expect(formulas(out)).toEqual(formulas(TEMPLATE));
    const touched = [
      SHEET,
      'xl/sharedStrings.xml',
      'xl/drawings/drawing1.xml',
      'xl/drawings/_rels/drawing1.xml.rels',
    ];
    const is = readZipEntries(out);
    for (const [n, b] of readZipEntries(TEMPLATE))
      if (!touched.includes(n)) expect(is.get(n), n).toEqual(b);
    expect(text(out, 'xl/workbook.xml')).toContain('state="hidden" name="Dept List"');
  });

  it('the signature is a part, a relationship and an anchor that name each other', () => {
    expect(readZipEntries(out).get('xl/media/signature.png')).toEqual(PNG);
    const rels = text(out, 'xl/drawings/_rels/drawing1.xml.rels');
    const id = /Id="(rId\d+)"[^>]*Target="\.\.\/media\/signature\.png"/.exec(rels)?.[1];
    expect(id).toBe('rId2');
    expect(text(out, 'xl/drawings/drawing1.xml')).toContain(`r:embed="${id ?? ''}"`);
  });

  it('the twelfth row has the same date format as the first', () => {
    const l = line({ noReceiptReason: 'x' });
    const full = fillExpenseForm(TEMPLATE, {
      rows: Array.from({ length: 12 }, () => ({ line: l })),
      organiser: {},
      signedOn: '2027-03-20',
    });
    const style = (ref: string) =>
      new RegExp(`<c r="${ref}"( s="\\d+")`).exec(text(full, SHEET))?.[1];
    expect(style('B22')).toBe(style('B11'));
    expect(readExpenseForm(full).reimbursable?.cell).toBe('121.20');
  });

  it('a form filled in already, or another form, is not written over', () => {
    expect(() => fillExpenseForm(out, fill)).toThrow(/not an empty cell/);
    const other = Buffer.from(
      text(TEMPLATE, 'xl/sharedStrings.xml').replace('PHONE NUMBER', 'FAX'),
    );
    expect(() =>
      fillExpenseForm(rewriteZip(TEMPLATE, new Map([['xl/sharedStrings.xml', other]])), fill),
    ).toThrow(/D4 says "FAX"/);
  });
});

describe('the report: all checks before there is a file', () => {
  const two = { 'a.pdf': pdf('A'), 'b.pdf': pdf('B') };
  const later = line({ file: 'a.pdf', date: '2027-03-09' });
  const sooner = line({ file: 'b.pdf', date: '2027-03-04', reasons: ['a flag'] });

  it('rows in receipt date order, the PDF in the order of the rows, a flag never stops it', () => {
    const r = prepareReport(input([later, sooner], repo(two)));
    expect(r.refusals).toEqual([]);
    expect(r.missing).toEqual([]);
    expect(r.rows.map((x) => [x.line.date, x.pages])).toEqual([
      ['2027-03-04', { from: 1, to: 1 }],
      ['2027-03-09', { from: 2, to: 2 }],
    ]);
    expect(r.files?.form).toBeDefined();
  });

  it('what the organiser has not set up is left out and named, and the rest is made', () => {
    const r = prepareReport(input([sooner], repo({ 'b.pdf': pdf('B') }), { organiser: {} }));
    expect(r.refusals).toEqual([]);
    expect(r.missing.join('\n')).toBe(
      'full name: ORGANISER_NAME\nemail: ORGANISER_EMAIL\nphone number: ORGANISER_PHONE\npostal address: ORGANISER_POSTAL_ADDRESS',
    );
    expect(r.files).toBeDefined();
  });

  it('with no signature, or a file that is no image, there is no report', () => {
    const without = (signature: Buffer | null) =>
      prepareReport(input([sooner], repo({ 'b.pdf': pdf('B') }, signature)));
    expect(without(null)).toMatchObject({
      refusals: ['your signature is not at private/signature.png'],
      missing: [],
    });
    expect(without(null).files).toBeUndefined();
    const text = without(Buffer.from('not an image'));
    expect(text.refusals).toEqual(['your signature: private/signature.png is not an image']);
    expect(text.files).toBeUndefined();
  });

  it.each<[string, (root: string) => ReportInput, RegExp]>([
    ['no line', (r) => input([], r), /no expense line/],
    ['a receipt with no row', (r) => input([sooner], r), /a receipt with no row: .*a\.pdf/],
    [
      'a row with neither receipt nor reason',
      (r) => input([later, sooner, line()], r),
      /3\. .*no receipt, and no reason/,
    ],
    [
      'two currencies',
      (r) => input([later, { ...sooner, currency: 'USD' }], r),
      /do not add up to one total.*EUR and USD/,
    ],
    [
      'a line that is not reimbursable: the form would claim it',
      (r) => input([later, { ...sooner, reimbursable: false }], r),
      /adds up every row, 20\.20, and 10\.10 is reimbursable/,
    ],
    [
      'thirteen lines',
      (r) =>
        input(
          [later, sooner, ...Array.from({ length: 11 }, () => line({ noReceiptReason: 'x' }))],
          r,
        ),
      /13 lines, and the form has 12/,
    ],
    [
      'pages in another order',
      (r) =>
        input([later, sooner], r, {
          merge: (p) => ({ ...fakeMerge(p), merged: [...fakeMerge(p).merged].reverse() }),
        }),
      /page 1 of the merged PDF is not the page the rows put there/,
    ],
  ])('refused, with no file: %s', (_what, make, why) => {
    const r = prepareReport(make(repo(two)));
    expect(r.refusals.join('\n')).toMatch(why);
    expect(r.files).toBeUndefined();
  });

  it('two lines on one receipt share its page', () => {
    const r = prepareReport(
      input([sooner, { ...sooner, description: 'cups' }], repo({ 'b.pdf': pdf('B') })),
    );
    expect(r.rows.map((x) => x.pages)).toEqual([
      { from: 1, to: 1 },
      { from: 1, to: 1 },
    ]);
  });
});

describe('the results beside the formulas are recalculated by another program', () => {
  const rows = [
    { line: line({ noReceiptReason: 'x' }) },
    { line: line({ noReceiptReason: 'y', amountCents: 1250 }) },
  ];
  const good = fillExpenseForm(TEMPLATE, { rows, organiser: {}, signedOn: '2027-03-20' });
  /** The same file with one written result changed, which is what a mistake here would look like. */
  const withResult = (from: string, to: string): Buffer => {
    const sheet = text(good, SHEET);
    expect(sheet.split(`</f><v>${from}</v>`)).toHaveLength(2);
    return rewriteZip(
      good,
      new Map([[SHEET, Buffer.from(sheet.replace(`</f><v>${from}</v>`, `</f><v>${to}</v>`))]]),
    );
  };

  it('all thirteen formulas are compared, and one that differs refuses, saying both numbers', () => {
    expect(formulaResults(good).size).toBe(13);
    expect(recalculationRefusals(good, fakeRecalculate)).toEqual([]);
    expect(recalculationRefusals(withResult('22.60', '22.61'), fakeRecalculate)).toEqual([
      expect.stringMatching(/^sheet1!I24: the file says 22\.61, recalculated it is 22\.6/),
    ]);
  });

  it('a program that only repeats what the file says proves nothing, and refuses', () => {
    const r = recalculationRefusals(good, (x) => x);
    expect(r).toHaveLength(13);
    expect(r[0]).toMatch(/did not recalculate/);
  });

  it('with no LibreOffice there is no report', () => {
    const r = prepareReport(
      input([line({ noReceiptReason: 'x' })], repo(), {
        recalculate: libreOffice('/nowhere/soffice'),
      }),
    );
    expect(r.refusals.join()).toMatch(/could not be recalculated: LibreOffice is not at \/nowhere/);
    expect(r.files).toBeUndefined();
  });

  it.skipIf(!existsSync(SOFFICE))(
    'LibreOffice itself: agrees with a right file, refuses a wrong one, and leaves nothing behind',
    () => {
      // A temporary folder of this test's own: another run on this machine may be using the shared one.
      const temp = mkdtempSync(join(tmpdir(), 'recalc-test-'));
      vi.stubEnv('TMPDIR', temp);
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      expect(recalculationRefusals(good, libreOffice(SOFFICE))).toEqual([]);
      expect(recalculationRefusals(withResult('22.60', '22.61'), libreOffice(SOFFICE))).toEqual([
        expect.stringMatching(/^sheet1!I24: the file says 22\.61, recalculated it is 22\.6/),
      ]);
      expect(readdirSync(temp).filter((n) => n.startsWith('expense-recalc-'))).toEqual([]);
    },
    60_000,
  );
});

describe.skipIf(process.platform !== 'darwin')('one PDF of real receipts, with PDFKit', () => {
  it('keeps every page, makes a photo a page, and sees a page out of place', () => {
    const root = repo({ 'two.pdf': pdf('FIRST', 'SECOND'), 'one.pdf': pdf('THIRD') });
    const photo = join(root, receiptPath('photo.jpg'));
    spawnSync('sips', ['-s', 'format', 'jpeg', join(root, receiptPath('one.pdf')), '--out', photo]);
    expect(existsSync(photo)).toBe(true);
    const m = mergeReceipts(
      ['two.pdf', 'photo.jpg', 'one.pdf'].map((n) => join(root, receiptPath(n))),
    );
    expect(m.pages).toEqual([
      { from: 1, to: 2 },
      { from: 3, to: 3 },
      { from: 4, to: 4 },
    ]);
    expect(m.pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pageOrderRefusals(m)).toEqual([]);
    const [a, b, ...rest] = m.merged;
    if (!a || !b) throw new Error('no pages');
    expect(pageOrderRefusals({ ...m, merged: [b, a, ...rest] })).toHaveLength(2);
    expect(pageOrderRefusals({ ...m, merged: m.merged.slice(1) })).toHaveLength(1);
  });

  it('a file that cannot be opened is a refusal, not a page left out', () => {
    const r = prepareReport({
      eventId: EVENT,
      lines: [line({ file: 'bad.pdf' })],
      organiser: ORGANISER,
      signedOn: '2027-03-20',
      recalculate: fakeRecalculate,
      root: repo({ 'bad.pdf': Buffer.from('%PDF-1.4 nothing') }),
    });
    expect(r.refusals.join()).toMatch(/bad\.pdf cannot be opened/);
    expect(r.files).toBeUndefined();
  });
});

describe('handed over: it waits until it is recorded as done', () => {
  it('is produced, with both files and no text; a line corrected afterwards makes it stale', async () => {
    const h = await buildIntake();
    const expenses = [line({ noReceiptReason: 'paid cash' })];
    await seed(() => h.admin.patch(h.feb._id, { expenses, date: '2026-12-01T18:30:00.000Z' }));
    const ctx = async () =>
      loadRecordContext(await h.admin.find(h.feb._id), {
        organisations: h.organisations,
        speakers: h.speakers,
        contacts: () => Promise.resolve([]),
        organiser: {},
        timeZone: 'Europe/Lisbon',
        missingFiles: () => [],
      });
    await h.publications.handOverReport(await ctx(), { form: PNG, receipts: PNG }, 'gen');
    const [w] = await h.publications.waiting();
    expect(w).toMatchObject({
      output: 'expense_report',
      state: 'produced',
      text: null,
      image: null,
      changed: [],
      problem: null,
    });
    expect(readFileSync(w?.files?.form ?? '')).toEqual(PNG);
    expect(w?.files?.receipts).toMatch(/expense-receipts-.*\.pdf$/);
    const work = eventWork(await ctx(), h.clock.now);
    expect(renderWork(work ? [work] : [], undefined)).toContain(
      '  • expense report: made, to attach to the closing form',
    );
    expect(renderReadiness(readiness(await ctx(), h.clock.now))).toContain(
      'Expense report: produced, to attach to the closing form',
    );

    await seed(() =>
      h.admin.patch(h.feb._id, {
        expenses: [line({ noReceiptReason: 'paid cash', amountCents: 999 })],
      }),
    );
    expect((await h.publications.waiting())[0]?.changed).toEqual(['row 1: changed']);

    await seed(() =>
      h.admin.patch(h.feb._id, {
        produced: [{ output: 'expense_report', on: '2026-12-16T00:00:00.000Z' }],
        handovers: [],
      }),
    );
    expect(await h.publications.waiting()).toEqual([]);
    const outputs = join(h.root, 'private', 'events', h.feb._id, 'outputs');
    const before = readdirSync(outputs).length;
    await expect(h.publications.handOverReport(await ctx(), { form: PNG }, 'gen')).rejects.toThrow(
      /already recorded as done/,
    );
    expect(readdirSync(outputs)).toHaveLength(before);
  });

  it('a report is files and a post is a text, never the other way round', () => {
    const at = new Date('2026-12-16T00:00:00.000Z');
    const ok = (h: object): boolean => HandoverSchema.safeParse({ at, ...h }).success;
    expect(ok({ output: 'expense_report', files: { form: 'a' } })).toBe(true);
    expect(ok({ output: 'expense_report', text: 'a' })).toBe(false);
    expect(ok({ output: 'announcement', text: 'a' })).toBe(true);
    expect(ok({ output: 'announcement', files: { form: 'a' } })).toBe(false);
    expect(ok({ output: 'announcement' })).toBe(false);
  });
});
