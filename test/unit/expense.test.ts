import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  EventPatchSchema,
  ExpenseLineSchema,
  type ExpenseLine,
} from '../../src/domain/event.schema.js';
import {
  FORM_WORDING,
  applyRules,
  expenseTotals,
  formDate,
  parsePrintedDate,
  printedToCents,
  categoryOf,
  formMerchant,
} from '../../src/events/expense-rules.js';
import {
  checkForm,
  readExpenseForm,
  renderExpenseForm,
  serialToIso,
} from '../../src/events/expense-form.js';
import {
  checkReading,
  currencyCode,
  maskReceipt,
  readReceipt,
  type ReceiptReading,
} from '../../src/events/receipt-read.js';
import { looksLikeReceipt, ocrLines } from '../../src/events/receipt-text.js';
import type { StructuredCall } from '../../src/llm/structured.js';
import { zipStored } from '../support/docx-builder.js';

// Fictional receipts throughout: the shapes of real Portuguese invoices, none of their contents.
const line = (over: Partial<ExpenseLine> = {}): ExpenseLine =>
  ExpenseLineSchema.parse({
    date: '2027-03-04',
    merchant: 'SAMPLE MERCADO S.A.',
    description: 'Snacks and soft drinks',
    category: 'food_beverage',
    currency: 'EUR',
    amountCents: 1000,
    reimbursable: true,
    ...over,
  });

describe("the expense rules, in the form's own words", () => {
  it(`travel: "${FORM_WORDING.travel}" — anything else is flagged, not refused`, () => {
    expect(applyRules({ category: 'travel', description: 'Taxi to the venue' }).flags).toEqual([]);
    expect(applyRules({ category: 'travel', description: 'Train to Porto' }).flags).toEqual([]);
    const r = applyRules({ category: 'travel', description: 'Flight to Madrid' });
    expect(r.flags.join()).toContain(FORM_WORDING.travel);
  });

  it(`other: "${FORM_WORDING.other}" — a warning, quoting the form (typo kept)`, () => {
    const r = applyRules({ category: 'other', description: 'Stickers' });
    expect(r.flags.join()).toContain('preaproved');
  });
});

describe('no reimbursability from item names: one receipt, one line, the printed total', () => {
  it('a receipt naming beer is still one reimbursable line at its printed total', () => {
    const r = applyRules({
      category: 'food_beverage',
      description: 'snacks, soft drinks and beer',
    });
    expect(r).toEqual({ flags: [] });
  });

  it('the alcohol rule is gone from the code, so it does not come back', () => {
    const files = [
      'src/events/expense-rules.ts',
      'src/events/receipt-draft.ts',
      'src/events/receipt-read.ts',
      'src/events/expense-form.ts',
      'scripts/event-expense.ts',
    ];
    for (const f of files) expect(readFileSync(f, 'utf8'), f).not.toMatch(/alcohol|C\/ALC|S\/ALC/i);
  });
});

describe('the category, from printed words; "other" is never derived', () => {
  it('a ride from its item names, whatever the operator company is called', () => {
    expect(categoryOf('Sample Unipessoal Lda', ['Preço da viagem (1-PT1-2)'])).toEqual({
      category: 'travel',
      rule: 'item "Preço da viagem (1-PT1-2)" names a taxi or ride',
    });
  });
  it("a supermarket from the merchant only: an item carrying the shop's brand decides nothing", () => {
    expect(categoryOf('SAMPLE LOJA S.A.', ['ICED TEA CONTINENTE PESSEGO 2L'])).toBeUndefined();
    expect(categoryOf('SAMPLE HIPERMERCADOS S.A.', ['X'])).toMatchObject({
      category: 'food_beverage',
    });
  });
  it('a restaurant from the merchant, then the items', () => {
    expect(categoryOf('Zuppo Lda', ['Uni Pizza Marguerit'])).toEqual({
      category: 'food_beverage',
      rule: 'item "Uni Pizza Marguerit" names a restaurant or food',
    });
  });
  it('words pointing two ways are reported, not resolved', () => {
    expect(categoryOf('Sample Restaurante', ['Taxi'])).toHaveProperty('ambiguous');
  });
});

describe('a ride shows its platform on the form, by rule; the issuer stays as printed', () => {
  const text =
    'FORNECEDOR\nSample Unipessoal Lda\nA taxa de serviço cobrada pela Bolt aos Operadores TVDE';
  it('a travel receipt printing a platform name shows the platform, with the line that set it', () => {
    expect(formMerchant('Sample Unipessoal Lda', 'travel', text)).toEqual({
      merchant: 'Bolt',
      rule: expect.stringContaining('cobrada pela Bolt aos') as string,
    });
    expect(formMerchant('Other Driver Lda', 'travel', 'Uber B.V.\nTrip fare')).toMatchObject({
      merchant: 'Uber',
    });
  });
  it('not travel, or no platform word (a reference such as "BOLTXX001" is not one): the fiscal name as printed', () => {
    expect(formMerchant('SAMPLE FERRAGENS LDA', 'other', 'BOLT M8 x 40')).toEqual({
      merchant: 'SAMPLE FERRAGENS LDA',
    });
    expect(formMerchant('Sample Unipessoal Lda', 'travel', 'FS BOLTXX001/1')).toEqual({
      merchant: 'Sample Unipessoal Lda',
    });
  });
});

describe('dates: an explicit order, never inferred', () => {
  it('YYYY-MM-DD is unambiguous', () => {
    expect(parsePrintedDate('2027-11-04', undefined)).toBe('2027-11-04');
  });
  it('04-11-2027 with no order given is NOT read', () => {
    expect(parsePrintedDate('04-11-2027', undefined)).toBeUndefined();
  });
  it('the same text reads differently by the order given, and only by it', () => {
    expect(parsePrintedDate('04-11-2027', 'dmy')).toBe('2027-11-04');
    expect(parsePrintedDate('04/11/2027 13:08', 'dmy')).toBe('2027-11-04');
    expect(parsePrintedDate('04/11/27', 'mdy')).toBe('2027-04-11');
  });
  it('day and month are not told apart by their values: 13-01 with order mdy is no date', () => {
    expect(parsePrintedDate('13-01-2027', 'mdy')).toBeUndefined();
  });
  it("stored ISO; the form's MM/DD/YY only when the form is produced", () => {
    expect(formDate('2027-11-04')).toBe('11/04/27');
  });
});

describe('amounts: printed text to cents', () => {
  it.each([
    ['13,20', 1320],
    ['EUR 13,20', 1320],
    ['Eur 187,40', 18740],
    ['1.234,56', 123456],
    ['12.30', 1230],
  ])('%s -> %d', (p, c) => {
    expect(printedToCents(p)).toBe(c);
  });
  it.each(['14', '14,1', 'about 14', ''])('%s is not an amount', (p) => {
    expect(printedToCents(p)).toBeUndefined();
  });
});

describe('totals are computed and cannot be set', () => {
  it('reimbursable, non-reimbursable and per category, from the lines', () => {
    const t = expenseTotals([
      line({ amountCents: 1410, category: 'travel', description: 'Taxi' }),
      line({ amountCents: 2990, reimbursable: false }),
      line({ amountCents: 10613 }),
    ]);
    expect(t.reimbursableCents).toBe(1410 + 10613);
    expect(t.nonReimbursableCents).toBe(2990);
    expect(t.perCategoryCents).toEqual({ travel: 1410, food_beverage: 2990 + 10613, other: 0 });
  });

  it('there is no field to type a total into', () => {
    expect(EventPatchSchema.safeParse({ expenseTotals: { reimbursable: 1 } }).success).toBe(false);
    expect(ExpenseLineSchema.safeParse({ ...line(), total: 5 }).success).toBe(false);
  });

  it('an expense line refuses a bank detail like every other string of the record', () => {
    const iban = ['PT50', '0002', '0123', '1234', '5678', '9015', '4'].join(' ');
    expect(ExpenseLineSchema.safeParse({ ...line(), description: `wire to ${iban}` }).success).toBe(
      false,
    );
  });
});

// ---- the receipt reader: verbatim, in code ----------------------------------------------------------

const RECEIPT = [
  'SAMPLE MERCADO S.A.',
  'Fatura Recibo Original',
  'Nro: FR X/1 04/11/2027 13:08',
  'Cliente: Some Customer',
  'Morada: Rua Sample 1',
  '(C) REF C/GAS COLA 2X1,75LT',
  '4 X 4,49 17,96',
  'Desconto/Poupanca 1,16',
  '(C) CERV C/ALC T/P SAMPLE 30X25CL',
  '2 X 14,95 29,90',
  'Desconto/Poupanca 26,08',
  'TOTAL A PAGAR 47,86',
].join('\n');

const reading = (over: Partial<ReceiptReading> = {}): ReceiptReading => ({
  merchant: 'SAMPLE MERCADO S.A.',
  date: '04/11/2027',
  total: '47,86',
  currency: null,
  lines: [
    { text: '(C) REF C/GAS COLA 2X1,75LT', amount: '17,96', kind: 'item' },
    { text: 'Desconto/Poupanca', amount: '1,16', kind: 'discount' },
    { text: '(C) CERV C/ALC T/P SAMPLE 30X25CL', amount: '29,90', kind: 'item' },
    { text: 'Desconto/Poupanca', amount: '26,08', kind: 'discount' },
  ],
  ...over,
});

describe('receipts: copy, do not interpret', () => {
  it('keeps what is verbatim', () => {
    const p = checkReading(reading(), maskReceipt(RECEIPT));
    expect(p.merchant).toBe('SAMPLE MERCADO S.A.');
    expect(p.lines).toHaveLength(4);
    expect(p.refused).toEqual([]);
  });

  it('a merchant "corrected" by one letter is refused: stored as printed or not at all', () => {
    const p = checkReading(reading({ merchant: 'SAMPLE MERCADOS S.A.' }), RECEIPT);
    expect(p.merchant).toBeUndefined();
    expect(p.refused[0]?.field).toBe('merchant');
  });

  it('a computed amount (29,90 less 26,08) is refused: only printed amounts', () => {
    const p = checkReading(
      reading({
        lines: [{ text: '(C) CERV C/ALC T/P SAMPLE 30X25CL', amount: '3,82', kind: 'item' }],
      }),
      RECEIPT,
    );
    expect(p.lines).toEqual([]);
    expect(p.refused[0]?.reason).toMatch(/amount/);
  });

  it('the customer block never reaches the model', async () => {
    let seen = '';
    const call: StructuredCall = <T>(schema: z.ZodType<T>, prompt: string) => {
      seen = prompt;
      return Promise.resolve({ value: schema.parse(reading()), calls: [], model: {} as never });
    };
    await readReceipt(call, RECEIPT);
    expect(seen).not.toContain('Some Customer');
    expect(seen).not.toContain('Rua Sample');
    expect(seen).toContain('Cliente: [customer]');
  });

  it('a repeated item and a repeated discount label are matched in printed order, each to its own line', () => {
    const text = [
      '(C) REF C/GAS COLA 2X1,75LT',
      '4 X 4,49 17,96',
      'Desconto/Poupanca 1,16',
      '(C) REF C/GAS COLA 2X1,75LT',
      '4 X 3,79 15,16',
      'Desconto/Poupanca 0,76',
    ].join('\n');
    const p = checkReading(
      {
        merchant: null,
        date: null,
        total: null,
        currency: null,
        lines: [
          { text: '(C) REF C/GAS COLA 2X1,75LT', amount: '17,96', kind: 'item' },
          { text: 'Desconto/Poupanca', amount: '1,16', kind: 'discount' },
          { text: '(C) REF C/GAS COLA 2X1,75LT', amount: '15,16', kind: 'item' },
          { text: 'Desconto/Poupanca', amount: '0,76', kind: 'discount' },
        ],
      },
      text,
    );
    expect(p.refused).toEqual([]);
    expect(p.lines.map((l) => l.printed)).toEqual(['17,96', '1,16', '15,16', '0,76']);
  });

  it('a description that wraps onto the next line is still verbatim; a printed date is never masked', () => {
    const text =
      'Data da fatura:\n04-11-2027\n1 Preço da viagem\nPreço da viagem (1234567-\nPT1127-999)\n1,0 EUR 9,99';
    const masked = maskReceipt(text);
    expect(masked).toContain('04-11-2027');
    const p = checkReading(
      {
        merchant: null,
        date: '04-11-2027',
        total: null,
        currency: null,
        lines: [{ text: 'Preço da viagem (1234567-PT1127-999)', amount: '9,99', kind: 'item' }],
      },
      masked,
    );
    expect(p.date).toBe('04-11-2027');
    expect(p.lines).toHaveLength(1);
  });

  it('currency codes: as printed -> ISO, nothing guessed', () => {
    expect(currencyCode('Eur')).toBe('EUR');
    expect(currencyCode('€')).toBe('EUR');
    expect(currencyCode('dollars')).toBeUndefined();
  });

  it('a PDF that is not a receipt is never sent to the model', () => {
    expect(looksLikeReceipt(RECEIPT).ok).toBe(true);
    expect(looksLikeReceipt('Slide 1\nWelcome to the meetup').ok).toBe(false);
  });

  it('OCR boxes come back as lines in reading order', () => {
    expect(
      ocrLines([
        { t: '12,15', x: 0.8, y: 0.5, h: 0.02 },
        { t: 'Pizza Sample', x: 0.1, y: 0.501, h: 0.02 },
        { t: 'TOTAL:', x: 0.1, y: 0.3, h: 0.02 },
      ]),
    ).toEqual(['Pizza Sample   12,15', 'TOTAL:']);
  });
});

// ---- the form: read in code, to check the record against it --------------------------------------------

/** A minimal "(Same currency)" form: inline strings, the expense rows only. */
function fakeForm(
  rows: [string, string, string, string, string, string][],
  extra: { from?: string; to?: string; signed?: string; nonReimb?: string; reimb?: string } = {},
): Buffer {
  const cell = (ref: string, v: string): string =>
    /^\d+(?:\.\d+)?$/.test(v)
      ? `<c r="${ref}"><v>${v}</v></c>`
      : `<c r="${ref}" t="inlineStr"><is><t>${v}</t></is></c>`;
  const body = [
    `<row r="7">${cell('E7', 'From:')}${extra.from ? cell('F7', extra.from) : ''}</row>`,
    `<row r="8">${cell('E8', 'To:')}${extra.to ? cell('F8', extra.to) : ''}</row>`,
    `<row r="9">${cell('B9', 'EXPENSE DATE (MM/DD/YY)')}${cell('C9', 'Merchant')}</row>`,
    `<row r="10">${cell('E10', FORM_WORDING.travel)}</row>`,
    ...rows.map(([date, merchant, description, col, amount, currency], i) => {
      const r = String(11 + i);
      return `<row r="${r}">${cell(`B${r}`, date)}${cell(`C${r}`, merchant)}${cell(`D${r}`, description)}${cell(`${col}${r}`, amount)}${cell(`H${r}`, currency)}</row>`;
    }),
    `<row r="23">${cell('E23', 'NON-REIMBURSABLE =')}${extra.nonReimb ? cell('I23', extra.nonReimb) : ''}</row>`,
    `<row r="24">${cell('E24', 'REIMBURSABLE AMT. =')}${extra.reimb ? cell('I24', extra.reimb) : ''}</row>`,
    `<row r="26">${extra.signed ? cell('F26', extra.signed) : ''}</row>`,
    `<row r="31">${cell('F31', 'Date')}</row>`,
  ].join('');
  return zipStored({
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${body}</sheetData></worksheet>`,
  });
}

describe('the expense form: placeholders reported, the record checked against it', () => {
  it("the template's sample rows are detected and never imported", () => {
    const f = readExpenseForm(
      fakeForm([
        ['46023', 'TELEPIZZA', 'PIZZAS', 'F', '300', 'EUR'],
        ['46023', 'BOLT', 'TAXI TO THE VENUE', 'E', '20', 'EUR'],
      ]),
    );
    expect(f.rows).toEqual([]);
    expect(f.placeholders.map((p) => p.merchant)).toEqual(['TELEPIZZA', 'BOLT']);
    expect(f.placeholders[0]?.date).toBe('2026-01-01');
  });

  it('a date cell is the day it holds: "04/11" typed into MM/DD/YY is 11 April, in every row, From/To and the signature', () => {
    expect(serialToIso(46123)).toBe('2026-04-11');
    const f = readExpenseForm(
      fakeForm([['46123', 'SAMPLE MERCADO SA', 'Snacks', 'F', '17.96', 'EUR']], {
        from: '46123',
        to: '46123',
        signed: '46123',
      }),
    );
    expect(f.from).toEqual({ ref: 'F7', cell: '46123' });
    const text = checkForm(f, [line({ date: '2026-11-04', amountCents: 1796 })]).findings.join(
      '\n',
    );
    expect(text).toContain(
      'row 11: the form says 11 April 2026 (2026-04-11), the receipt 4 November 2026 (2026-11-04): day and month exchanged. "04/11" was typed into a MM/DD/YY field; 4 November 2026 is 11/04/26',
    );
    expect(text).toContain('"EXPENSE DATES" From: (F7): the form says 11 April 2026');
    expect(text).toContain('"EXPENSE DATES" To: (F8): the form says 11 April 2026');
    expect(text).toContain('the date beside the signature (F26) is 11 April 2026');
    expect(text).toContain(
      'merchant "SAMPLE MERCADO SA" on the form, "SAMPLE MERCADO S.A." in the record',
    );
  });

  it("one form line the record holds as two, an empty non-reimbursable total, the template's sample wording: all reported", () => {
    const f = readExpenseForm(
      fakeForm(
        [
          ['46330', 'SAMPLE MERCADO S.A.', 'Snacks', 'F', '47.86', 'EUR'],
          ['46330', 'Sample Taxis', 'TAXI TO THE VENUE', 'E', '14.1', 'EUR'],
        ],
        { reimb: '61.96' },
      ),
    );
    // two lines of one receipt, one set not reimbursable by the organiser in the database
    const record = [
      line({ date: '2026-11-04', amountCents: 1796, description: 'snacks', receipt: rec() }),
      line({
        date: '2026-11-04',
        amountCents: 2990,
        reimbursable: false,
        description: 'drinks',
        receipt: rec(),
      }),
      line({
        date: '2026-11-04',
        merchant: 'Sample Taxis',
        amountCents: 1410,
        category: 'travel',
        description: 'taxi',
      }),
    ];
    const text = checkForm(f, record).findings.join('\n');
    expect(text).toContain(
      'row 11: SAMPLE MERCADO S.A. 47.86 "Snacks" is ONE line on the form, with no split; the record splits the receipt into 17.96 reimbursable ("snacks") and 29.90 NOT reimbursable ("drinks")',
    );
    expect(text).toContain(
      'row 12: description "TAXI TO THE VENUE" is the blank template\'s sample wording, word for word (its sample row: BOLT, TAXI TO THE VENUE, 20.00)',
    );
    expect(text).toContain(
      'NON-REIMBURSABLE (E23): the form says nothing (empty), the receipts 29.90',
    );
    expect(text).toContain('REIMBURSABLE AMT. (I24): the form says 61.96, the receipts 32.06');
    expect(text).not.toContain('row 11: the form says'); // 46330 is 2026-11-04: no date finding
  });

  it('the template\'s sample wording: a phrase, never one common word ("PIZZAS" is anyone\'s)', () => {
    const f = readExpenseForm(
      fakeForm([
        ['46330', 'Sample Pizzaria', 'PIZZAS', 'F', '187.40', 'EUR'],
        ['46330', 'Bolt', 'TAXI TO THE VENUE', 'E', '14.1', 'EUR'],
      ]),
    );
    const text = checkForm(f, [
      line({
        date: '2026-11-04',
        merchant: 'Sample Pizzaria',
        description: 'pizzas',
        amountCents: 18740,
      }),
      line({
        date: '2026-11-04',
        merchant: 'Bolt',
        description: 'taxi',
        category: 'travel',
        amountCents: 1410,
      }),
    ]).findings.join('\n');
    expect(text).not.toContain('row 11: description "PIZZAS" is the blank template');
    expect(text).toContain('row 12: description "TAXI TO THE VENUE" is the blank template');
  });

  it('merchant spelling is compared as written (case and spacing aside); a ride line compares its platform', () => {
    const f = readExpenseForm(
      fakeForm([
        ['46330', 'Pizzaria Sample', 'pizzas', 'F', '187.40', 'EUR'],
        ['46330', 'BOLT', 'taxi', 'E', '14.1', 'EUR'],
      ]),
    );
    const text = checkForm(f, [
      line({
        date: '2026-11-04',
        merchant: 'Pizaria  Samplle',
        description: 'pizzas',
        amountCents: 18740,
      }),
      line({
        date: '2026-11-04',
        merchant: 'Bolt',
        description: 'taxi',
        category: 'travel',
        amountCents: 1410,
        receipt: { ...rec(), merchant: 'Sample Unipessoal Lda' },
      }),
    ]).findings.join('\n');
    expect(text).toContain(
      'row 11: merchant "Pizzaria Sample" on the form, "Pizaria  Samplle" in the record',
    );
    expect(text).not.toContain('row 12: merchant');
  });

  it('the form, produced from the record: MM/DD/YY and the computed totals', () => {
    const out = renderExpenseForm([
      line({ date: '2026-11-04', amountCents: 1410, category: 'travel', description: 'Taxi' }),
      line({
        date: '2026-11-04',
        amountCents: 2990,
        reimbursable: false,
        reasons: ['Alcohol is not reimbursable'],
      }),
    ]);
    expect(out).toContain('11/04/26 | SAMPLE MERCADO S.A. | Taxi | 14.10 |');
    expect(out).toContain('NON-REIMBURSABLE = 29.90 EUR');
    expect(out).toContain('REIMBURSABLE AMT. = 14.10 EUR');
  });
});

function rec(): NonNullable<ExpenseLine['receipt']> {
  return {
    path: 'private/events/x/receipts/r.pdf',
    lines: [],
    printedTotal: '47,86',
    read: 'text_layer',
  };
}
