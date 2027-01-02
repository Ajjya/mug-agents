import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import type { Event, ExpenseLine } from '../../src/domain/event.schema.js';
import {
  pendingDraftLines,
  renderDraft,
  rowToLine,
  type ReceiptDraft,
} from '../../src/events/receipt-draft.js';
import { describeParts, type ReceiptReading } from '../../src/events/receipt-read.js';
import { StructuredOutputError } from '../../src/llm/errors.js';
import type { StructuredCall } from '../../src/llm/structured.js';
import {
  draftReceipt,
  expenseCommand,
  filePins,
  orphanReceipts,
  receiptsCommand,
  type ExpenseDeps,
} from '../../scripts/event-expense.js';

/** A throwaway git repository whose `private/` is ignored, like the real one. */
function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'm5-receipts-'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(dir, '.gitignore'), 'private/\n');
  return dir;
}

// The shapes a Portuguese receipt puts to the reader, each kept because it once mattered: a quantity line under its item,
// a pack size with an X and a comma, one discount label repeated, a discount close to the whole price.
const SHOP = [
  'SAMPLE HIPERMERCADOS S.A.',
  'Fatura Recibo Original',
  'Nro: FR X/1 04/11/2027 10:42',
  'Cliente: Some Customer',
  '(A) SUMO C/GAS LIMA 3X1,25LT',
  '3 X 5,25 15,75',
  'Desconto/Poupanca 2,10',
  '(A) CERVEJA C/ALC G/F SAMPLE 24X20CL',
  '2 X 13,45 26,90',
  'Desconto/Poupanca 22,15',
  '(A) CERVEJA S/ALC SAMPLE 0,0% PK4X33CL',
  '3 X 3,15 9,45',
  'TOTAL A PAGAR 52,10',
  'Valores em EUR',
].join('\n');

const SHOP_READING: ReceiptReading = {
  merchant: 'SAMPLE HIPERMERCADOS S.A.',
  date: '04/11/2027',
  total: '52,10',
  currency: 'EUR',
  lines: [
    { text: '(A) SUMO C/GAS LIMA 3X1,25LT', amount: '15,75', kind: 'item' },
    { text: 'Desconto/Poupanca', amount: '2,10', kind: 'discount' },
    { text: '(A) CERVEJA C/ALC G/F SAMPLE 24X20CL', amount: '26,90', kind: 'item' },
    { text: 'Desconto/Poupanca', amount: '22,15', kind: 'discount' },
    { text: '(A) CERVEJA S/ALC SAMPLE 0,0% PK4X33CL', amount: '9,45', kind: 'item' },
  ],
};

/**
 * A ride invoice: issued in the driver's company name, lines excluding VAT (they do not reach the total, and nothing
 * checks that they do), the halves of a wrapped line reversed in the PDF's table.
 */
const RIDE = [
  'Fatura Simplificada FS X/1',
  'FORNECEDOR',
  'Sample Transportes Lda',
  'Data da fatura:',
  '04-11-2027',
  '1 Preço da viagem',
  'Preço da viagem (1234-',
  'PT4321-9)',
  '1,0 EUR 10,00 6% EUR 0,60 EUR 10,00',
  '2 Portagem',
  '9)',
  'Portagem (1234-PT4321-',
  '1,0 EUR 0,50 6% EUR 0,03 EUR 0,50',
  'MONTANTE DE IVA EUR 0,63',
  'TOTAL DA FATURA EUR 11,13',
  'A taxa de serviço cobrada pela Bolt aos Operadores TVDE numa base semanal',
].join('\n');

const RIDE_READING: ReceiptReading = {
  merchant: 'Sample Transportes Lda',
  date: '04-11-2027',
  total: '11,13',
  currency: 'EUR',
  lines: [
    { text: 'Preço da viagem (1234-PT4321-9)', amount: '10,00', kind: 'item' },
    { text: 'Portagem (1234-PT4321-9)', amount: '0,50', kind: 'item' },
  ],
};

/** The model, faked: the reading for the receipt it is shown, then descriptions. Records every prompt. */
function fakeModel(
  readings: Record<string, ReceiptReading>,
  descriptions: Record<string, string[]>,
): { call: StructuredCall; prompts: string[] } {
  const prompts: string[] = [];
  const call = (<T>(schema: z.ZodType<T>, prompt: string, o: { node: string }) => {
    prompts.push(prompt);
    const key = Object.keys(o.node === 'receipt-read' ? readings : descriptions).find((k) =>
      prompt.includes(k),
    );
    const value =
      o.node === 'receipt-read'
        ? readings[key ?? '']
        : { descriptions: descriptions[key ?? ''] ?? [] };
    return Promise.resolve({ value: schema.parse(value), calls: [] });
  }) as unknown as StructuredCall;
  return { call, prompts };
}

function eventStore(expenses: ExpenseLine[] = []): {
  event: () => Event;
  admin: ExpenseDeps['admin'];
  patches: () => number;
} {
  let event = {
    _id: 'eeeeeeeeeeeeeeeeeeeeeee1',
    title: 'Sample event',
    expenses,
  } as unknown as Event;
  let patches = 0;
  return {
    event: () => event,
    admin: {
      find: () => Promise.resolve(event),
      patch: (_id: string, p: Partial<Event> | ((e: Event) => Partial<Event>)) => {
        patches += 1;
        event = { ...event, ...(typeof p === 'function' ? p(event) : p) };
        return Promise.resolve(event);
      },
    },
    patches: () => patches,
  };
}

const texts: Record<string, string> = {};
const fakeRead = (path: string): { text: string; read: 'text_layer' } => ({
  text: texts[path] ?? '',
  read: 'text_layer',
});

function receiptFile(dir: string, name: string, text: string): string {
  const file = join(dir, name);
  writeFileSync(file, `%PDF-1.4 ${name}`);
  texts[file] = text;
  return file;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('receipts -> a finished draft: derived, never asked', () => {
  it('a shop receipt naming beer: ONE row at the printed total, reimbursable; category from the merchant, description from the items', async () => {
    const dir = repo();
    const file = receiptFile(dir, 'shop.pdf', SHOP);
    const { call, prompts } = fakeModel(
      { 'SAMPLE HIPERMERCADOS': SHOP_READING },
      { LIMA: ['snacks, soft drinks and beer'] },
    );
    const d = await draftReceipt(file, 'dmy', call, [], fakeRead);
    expect(
      d.rows.map((r) => [
        r.date,
        r.merchant,
        r.description,
        r.category,
        r.amountCents,
        r.reimbursable,
      ]),
    ).toEqual([
      [
        '2027-11-04',
        'SAMPLE HIPERMERCADOS S.A.',
        'snacks, soft drinks and beer',
        'food_beverage',
        5210,
        true,
      ],
    ]);
    expect(d.rows[0]?.lines).toEqual(
      SHOP_READING.lines.map((l) => ({ text: l.text, printed: l.amount, kind: l.kind })),
    );
    expect(d.rows[0]?.categoryRule).toBe(
      'merchant "SAMPLE HIPERMERCADOS S.A." names a supermarket',
    );
    expect(d.rows.flatMap((r) => r.flags)).toEqual([]);
    // the receipt reaches the model masked; the description prompt holds item names only
    expect(prompts[0]).not.toContain('Some Customer');
    expect(prompts[1]).not.toContain('SAMPLE HIPERMERCADOS');
    expect(prompts[1]).not.toContain('26,90');
  });

  it('a ride: one row at the printed total, the form shows the platform by rule, the issuer kept as printed', async () => {
    const dir = repo();
    const file = receiptFile(dir, 'ride.pdf', RIDE);
    const { call } = fakeModel({ 'Sample Transportes': RIDE_READING }, { Portagem: ['taxi'] });
    const d = await draftReceipt(file, 'dmy', call, [], fakeRead);
    expect(d.flags).toEqual([]);
    expect(d.rows).toHaveLength(1);
    expect(d.rows[0]).toMatchObject({
      merchant: 'Bolt',
      printedMerchant: 'Sample Transportes Lda',
      merchantRule: expect.stringContaining('cobrada pela Bolt aos') as string,
      category: 'travel',
      amountCents: 1113,
      description: 'taxi',
      reimbursable: true,
      categoryRule: 'item "Preço da viagem (1234-PT4321-9)" names a taxi or ride',
    });
    const row = d.rows[0];
    if (!row) throw new Error('no row');
    const r = rowToLine(d, row, 'private/events/x/receipts/ride.pdf');
    if (!('line' in r)) throw new Error(r.missing.join());
    expect(r.line.merchant).toBe('Bolt');
    expect(r.line.receipt?.merchant).toBe('Sample Transportes Lda');
    expect(renderDraft([d])).toContain('printed issuer "Sample Transportes Lda" kept on the line');
    // a ride recorded before the rule (merchant = the issuer) is still the same receipt: not pending again
    const { merchant: _issuer, ...receipt } = r.line.receipt ?? {
      path: '',
      lines: [],
      printedTotal: '',
      read: 'text_layer' as const,
    };
    const old = { ...r.line, merchant: 'Sample Transportes Lda', receipt };
    const draft = { eventId: 'x', createdAt: 'now', receipts: [d] };
    expect(pendingDraftLines(draft, [old]).lines).toEqual([]);
    expect(pendingDraftLines(draft, []).lines).toHaveLength(1);
    // the draft-time note "already in the record" is never stored on a line
    const noted = {
      ...d,
      flags: ['already in the record (same issuer, date and printed total): x'],
    };
    const stored = rowToLine(noted, row, 'p');
    expect('line' in stored && stored.line.reasons).toBeFalsy();
  });

  it('what cannot be derived is FLAGGED, never asked: an unresolved date, a missing category; lines short of the total are not', async () => {
    const dir = repo();
    const file = receiptFile(
      dir,
      'odd.pdf',
      SHOP.replace('SAMPLE HIPERMERCADOS S.A.', 'SAMPLE LOJA S.A.'),
    );
    const { call } = fakeModel(
      {
        'SAMPLE LOJA': {
          ...SHOP_READING,
          merchant: 'SAMPLE LOJA S.A.',
          total: '52,10',
          lines: SHOP_READING.lines.slice(0, 2),
        },
      },
      { LIMA: ['soft drinks'] },
    );
    const d = await draftReceipt(file, undefined, call, [], fakeRead);
    const flags = [...d.flags, ...d.rows.flatMap((r) => r.flags)].join('\n');
    expect(flags).toContain('not resolved by --date-order (none given)');
    expect(flags).not.toMatch(/reconcile|add up/);
    expect(d.rows[0]?.amountCents).toBe(5210);
    expect(flags).toContain('no item name or merchant word determines the category');
    expect(d.rows[0]?.date).toBeUndefined();
    expect(d.rows[0]?.category).toBeUndefined();
  });

  it('the printed total is the amount: lines that do not reach it change nothing', async () => {
    const dir = repo();
    const file = receiptFile(
      dir,
      'short.pdf',
      SHOP.replace('TOTAL A PAGAR 52,10', 'TOTAL A PAGAR 99,99'),
    );
    const { call } = fakeModel(
      { 'SAMPLE HIPERMERCADOS': { ...SHOP_READING, total: '99,99' } },
      { LIMA: ['snacks, soft drinks and beer'] },
    );
    const d = await draftReceipt(file, 'dmy', call, [], fakeRead);
    expect(d.rows.map((r) => [r.amountCents, r.reimbursable])).toEqual([[9999, true]]);
    expect(d.flags).toEqual([]);
  });

  it('a file that cannot be read is a row in the table, flagged; nothing reaches the model', async () => {
    const dir = repo();
    const notPdf = join(dir, 'photo.jpg');
    writeFileSync(notPdf, 'x');
    const deck = receiptFile(dir, 'deck.pdf', 'Slides about vector search');
    const { call, prompts } = fakeModel({}, {});
    const a = await draftReceipt(notPdf, 'dmy', call, [], fakeRead);
    const b = await draftReceipt(deck, 'dmy', call, [], fakeRead);
    expect(prompts).toEqual([]);
    const table = renderDraft([a, b]);
    expect(table).toContain('photo.jpg: cannot be read: not a PDF');
    expect(table).toContain('deck.pdf: not read as a receipt');
  });

  it('the table: every row with date, merchant, description, category, amount, reimbursable, file, rule, flags', () => {
    const d: ReceiptDraft = {
      file: '/x/r.pdf',
      read: 'ocr',
      printedTotal: '11,35',
      rows: [
        {
          date: '2027-11-04',
          merchant: 'Sample Pizzaria',
          description: 'pizzas',
          category: 'food_beverage',
          categoryRule: 'merchant "Sample Pizzaria" names a restaurant or food',
          currency: 'EUR',
          amountCents: 1135,
          reimbursable: true,
          lines: [],
          flags: [],
        },
      ],
      flags: [
        'read by OCR from a photo: the merchant and amounts may be misread; compare with the receipt',
      ],
    };
    const out = renderDraft([d]);
    for (const h of [
      'date',
      'merchant',
      'description',
      'category',
      'amount',
      'reimb.',
      'receipt',
      'category set by',
      'flags',
    ])
      expect(out).toContain(h);
    const row = out.split('\n').find((l) => l.startsWith('1 '));
    expect(row?.split('|').map((c) => c.trim())).toEqual([
      '1',
      '2027-11-04',
      'Sample Pizzaria',
      'pizzas',
      'Event Food & Beverages',
      '11.35 EUR',
      'yes',
      'r.pdf',
      'merchant "Sample Pizzaria" names a restaurant or food',
      '!1',
    ]);
    expect(out).toContain('[1] r.pdf: read by OCR');
  });
});

describe('nothing is written until accepted; corrections are commands, not questions', () => {
  it('receipts writes only the draft; accept writes exactly it; a second accept adds nothing', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const root = repo();
    const dir = mkdtempSync(join(tmpdir(), 'm5-rcpt-in-'));
    receiptFile(dir, 'shop.pdf', SHOP);
    const store = eventStore();
    const { call } = fakeModel(
      { 'SAMPLE HIPERMERCADOS': SHOP_READING },
      { LIMA: ['snacks, soft drinks and beer'] },
    );
    // receiptsCommand reads with the real reader: give it the draft directly instead
    const d = await draftReceipt(join(dir, 'shop.pdf'), 'dmy', call, [], fakeRead);
    const draftPath = join(root, 'private', 'events', store.event()._id, 'receipts', 'draft.json');
    // the same path receiptsCommand writes; created through the guard
    const { receiptDraftPath } = await import('../../src/events/material.js');
    expect(receiptDraftPath(store.event()._id, { root }).abs).toBe(draftPath);
    writeFileSync(
      draftPath,
      JSON.stringify({ eventId: store.event()._id, createdAt: 'now', receipts: [d] }),
    );
    expect(store.patches()).toBe(0);

    await expenseCommand(store.event(), { sub: 'accept' }, { admin: store.admin, root });
    const lines = store.event().expenses ?? [];
    expect(lines.map((l) => [l.description, l.amountCents, l.reimbursable])).toEqual([
      ['snacks, soft drinks and beer', 5210, true],
    ]);
    expect(lines[0]?.receipt?.path).toMatch(/^private\/events\/.+\/receipts\/shop-.+\.pdf$/);
    expect(existsSync(draftPath)).toBe(false);
    await expect(
      expenseCommand(store.event(), { sub: 'accept' }, { admin: store.admin, root }),
    ).rejects.toThrow(/no draft/);
  });

  it('receiptsCommand asks nothing and does not touch the record', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const root = repo();
    const dir = mkdtempSync(join(tmpdir(), 'm5-rcpt-in-'));
    writeFileSync(join(dir, 'note.txt'), 'not a receipt');
    const store = eventStore();
    const { call } = fakeModel({}, {});
    await receiptsCommand(store.event(), dir, 'dmy', call, { admin: store.admin, root });
    expect(store.patches()).toBe(0);
    const draft = JSON.parse(
      readFileSync(
        join(root, 'private', 'events', store.event()._id, 'receipts', 'draft.json'),
        'utf8',
      ),
    ) as { receipts: { flags: string[] }[] };
    expect(draft.receipts[0]?.flags[0]).toContain('not a PDF');
  });

  it('expense set corrects one field; reimbursability is left as stored, never set by the tool', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const store = eventStore([
      {
        date: '2027-11-04',
        merchant: 'Pizaria Sample',
        description: 'pizzas',
        category: 'food_beverage',
        currency: 'EUR',
        amountCents: 1000,
        reimbursable: false, // set by the organiser in the database
      },
    ]);
    await expenseCommand(
      store.event(),
      { sub: 'set', at: '1', field: 'merchant', value: 'Pizzaria Sample' },
      { admin: store.admin },
    );
    expect(store.event().expenses?.[0]?.merchant).toBe('Pizzaria Sample');
    await expenseCommand(
      store.event(),
      { sub: 'set', at: '1', field: 'description', value: 'pizzas and beer' },
      { admin: store.admin },
    );
    expect(store.event().expenses?.[0]?.reimbursable).toBe(false); // untouched by a correction
    await expect(
      expenseCommand(
        store.event(),
        { sub: 'set', at: '1', field: 'reimbursable', value: 'true' },
        { admin: store.admin },
      ),
    ).rejects.toThrow(/never set/);
    await expect(
      expenseCommand(
        store.event(),
        { sub: 'set', at: '1', field: 'date', value: '04/11/2027' },
        { admin: store.admin },
      ),
    ).rejects.toThrow(/YYYY-MM-DD/);
  });

  it('add and remove act at once: the command is the instruction', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const store = eventStore();
    await expenseCommand(
      store.event(),
      {
        sub: 'add',
        date: '2027-11-04',
        merchant: 'Sample Táxis Lda',
        description: 'taxi to the venue',
        amount: '9,50',
        category: 'travel',
        noReceiptReason: 'paid cash, no receipt issued',
      },
      { admin: store.admin },
    );
    expect(store.event().expenses).toHaveLength(1);
    await expenseCommand(store.event(), { sub: 'remove', at: '1' }, { admin: store.admin });
    expect(store.event().expenses).toHaveLength(0);
  });
});

describe('a row has its receipt, or a recorded reason why there is none', () => {
  const REASON = 'paid cash, no receipt issued';
  const TAXI = {
    date: '2027-11-04',
    merchant: 'Sample Táxis Lda',
    description: 'taxi to the venue',
    category: 'travel' as const,
    currency: 'EUR',
    amountCents: 950,
    reimbursable: true,
  };
  const withReceipt = (path: string) => ({
    ...TAXI,
    receipt: { path, lines: [], printedTotal: '9,50', read: 'text_layer' as const },
  });
  const capture = () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const text = (m: typeof out): string => m.mock.calls.map((c) => String(c[0])).join('\n');
    return { out: () => text(out), err: () => text(err) };
  };

  it('expense add without a reason is refused and adds nothing; with one, the reason is on the line', async () => {
    const io = capture();
    const store = eventStore();
    const add = {
      sub: 'add',
      date: TAXI.date,
      merchant: TAXI.merchant,
      description: TAXI.description,
      amount: '9,50',
      category: 'travel',
    };
    for (const noReceiptReason of [undefined, '  '])
      await expect(
        expenseCommand(store.event(), { ...add, noReceiptReason }, { admin: store.admin }),
      ).rejects.toThrow(/--no-receipt-reason/);
    expect(store.event().expenses ?? []).toEqual([]);
    await expenseCommand(
      store.event(),
      { ...add, noReceiptReason: REASON },
      { admin: store.admin },
    );
    expect(store.event().expenses?.[0]?.noReceiptReason).toBe(REASON);
    expect(io.out()).toContain(`(no receipt: ${REASON})`);
  });

  it('expense form is refused, naming the rows, and prints no form; a reason lets it through, shown', async () => {
    const io = capture();
    const root = repo();
    const store = eventStore([]);
    const id = store.event()._id;
    const dir = join(root, 'private', 'events', id, 'receipts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'kept.pdf'), 'x');
    const at = (n: string): string => `private/events/${id}/receipts/${n}`;
    const s = eventStore([withReceipt(at('kept.pdf')), TAXI, withReceipt(at('lost.pdf'))]);
    const deps = { admin: s.admin, root };
    expect(await expenseCommand(s.event(), { sub: 'form' }, deps)).toBe(1);
    expect(io.out()).toBe('');
    expect(io.err()).toContain('Refused, 2 thing(s) wrong');
    expect(io.err()).toContain('  row 2: Sample Táxis Lda 9.50 EUR, 2027-11-04 — no receipt');
    expect(io.err()).toMatch(/ {2}row 3: .*not in the event's folder: .*lost\.pdf/);
    const why = (n: string, value: string) =>
      expenseCommand(s.event(), { sub: 'set', at: n, field: 'no-receipt-reason', value }, deps);
    await expect(why('1', REASON)).rejects.toThrow(/has its receipt/);
    await expect(why('2', ' ')).rejects.toThrow(/in words/);
    await why('2', REASON);
    await why('3', 'the paper was lost');
    expect(await expenseCommand(s.event(), { sub: 'form' }, deps)).toBe(0);
    expect(io.out()).toContain(`Sample Táxis Lda 9.50: no receipt: ${REASON}`);
    expect(io.out()).toContain('no receipt: the paper was lost');
    await expenseCommand(s.event(), { sub: 'list' }, deps);
    expect(io.out()).toContain(`reimbursable  (no receipt: ${REASON})`);
  });
});

describe('descriptions are stable: same receipt, same words', () => {
  /** A model that words its description differently every time it is asked. */
  function driftingModel(): { call: StructuredCall; describes: () => number } {
    let n = 0;
    const words = ['snacks, drinks and tableware', 'fries, soft drinks and cups', 'party food'];
    const call = (<T>(schema: z.ZodType<T>, _prompt: string, o: { node: string }) => {
      if (o.node === 'receipt-read')
        return Promise.resolve({ value: schema.parse(SHOP_READING), calls: [] });
      const d = words[n % words.length];
      n += 1;
      return Promise.resolve({ value: schema.parse({ descriptions: [d] }), calls: [] });
    }) as unknown as StructuredCall;
    return { call, describes: () => n };
  }

  it("reading one receipt twice gives the identical description: it is pinned to the file's bytes", async () => {
    const root = repo();
    const file = receiptFile(mkdtempSync(join(tmpdir(), 'm5-pin-')), 'shop.pdf', SHOP);
    const { call, describes } = driftingModel();
    const first = await draftReceipt(file, 'dmy', call, [], fakeRead, {
      pins: filePins('eeeeeeeeeeeeeeeeeeeeeee1', root),
      root,
    });
    // a new run: the pins are read back from the event's receipts folder
    const second = await draftReceipt(file, 'dmy', call, [], fakeRead, {
      pins: filePins('eeeeeeeeeeeeeeeeeeeeeee1', root),
      root,
    });
    expect(first.rows[0]?.description).toBe('snacks, drinks and tableware');
    expect(second.rows[0]?.description).toBe(first.rows[0]?.description);
    expect(describes()).toBe(1); // asked once, ever, for these bytes
  });

  it("an accepted line's description is never rewritten by a new draft", async () => {
    const root = repo();
    const file = receiptFile(mkdtempSync(join(tmpdir(), 'm5-acc-')), 'shop.pdf', SHOP);
    const stored = join(root, 'private', 'shop-copy.pdf');
    mkdirSync(join(root, 'private'), { recursive: true });
    copyFileSync(file, stored);
    const recorded: ExpenseLine = {
      date: '2027-11-04',
      merchant: 'SAMPLE HIPERMERCADOS S.A.',
      description: 'my own words',
      category: 'food_beverage',
      currency: 'EUR',
      amountCents: 5210,
      reimbursable: true,
      receipt: {
        path: 'private/shop-copy.pdf',
        lines: [],
        printedTotal: '52,10',
        read: 'text_layer',
      },
    };
    const { call, describes } = driftingModel();
    const d = await draftReceipt(file, 'dmy', call, [recorded], fakeRead, { root });
    expect(d.rows[0]?.description).toBe('my own words');
    expect(describes()).toBe(0);
    expect(d.flags.join()).toContain('its description is the recorded one');
  });
});

describe("the description's eight-word limit is enforced, not reported", () => {
  /** Validation as the ladder does it: an answer that fails the schema is a failed call. */
  const strict = (answer: string[]): StructuredCall =>
    (<T>(schema: z.ZodType<T>) => {
      const r = schema.safeParse({ descriptions: answer });
      return r.success
        ? Promise.resolve({ value: r.data, calls: [] })
        : Promise.reject(
            new StructuredOutputError('receipt-describe', [], ['too long'], 'ladder_exhausted'),
          );
    }) as unknown as StructuredCall;

  it('nine words fail validation: no description, never a long one', async () => {
    const nine = 'nuts, sparkling water, lemonade, cider, herbal tea and cups';
    expect(nine.split(/\s+/)).toHaveLength(9);
    expect((await describeParts(strict([nine]), [['X']])).descriptions).toEqual([undefined]);
  });

  it('eight words pass; "alcohol-free" is one word', async () => {
    const eight = 'snacks, soft drinks, alcohol-free beer and disposable tableware';
    expect((await describeParts(strict([eight]), [['X']])).descriptions).toEqual([eight]);
  });
});

describe('orphan receipts: kept files no line points to', () => {
  it('expense list names them, so they never pass for evidence', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const root = repo();
    const id = 'eeeeeeeeeeeeeeeeeeeeeee1';
    const dir = join(root, 'private', 'events', id, 'receipts');
    mkdirSync(dir, { recursive: true });
    for (const n of [
      'used.pdf',
      'stale.pdf',
      'draft.json',
      'descriptions.json',
      'draft.accepted-x.json',
    ])
      writeFileSync(join(dir, n), 'x');
    const line: ExpenseLine = {
      date: '2027-11-04',
      merchant: 'Bolt',
      description: 'taxi',
      category: 'travel',
      currency: 'EUR',
      amountCents: 1000,
      reimbursable: true,
      receipt: {
        path: `private/events/${id}/receipts/used.pdf`,
        lines: [],
        printedTotal: '10,00',
        read: 'text_layer',
      },
    };
    expect(orphanReceipts(id, [line], root)).toEqual([`private/events/${id}/receipts/stale.pdf`]);
    const store = eventStore([line]);
    await expenseCommand(store.event(), { sub: 'list' }, { admin: store.admin, root });
    const out = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(out).toContain('referenced by NO line');
    expect(out).toContain('stale.pdf');
    expect(out).not.toContain('  private/events/eeeeeeeeeeeeeeeeeeeeeee1/receipts/used.pdf\n');
  });

  it('expense list also names receipts cancelled or failed in the inbox: this event’s, and those for no event', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const root = repo();
    const store = eventStore([]);
    const id = store.event()._id;
    const inbox = join(root, 'private', 'events', '_inbox');
    mkdirSync(inbox, { recursive: true });
    for (const n of ['mine.jpg', 'loose.pdf', 'queued.jpg', 'theirs.pdf'])
      writeFileSync(join(inbox, n), 'x');
    const at = (n: string): string => `private/events/_inbox/${n}`;
    await expenseCommand(
      store.event(),
      { sub: 'list' },
      {
        admin: store.admin,
        root,
        inbox: [
          { file: at('mine.jpg'), eventId: id, open: false },
          { file: at('queued.jpg'), eventId: id, open: true },
          { file: at('theirs.pdf'), eventId: 'ffffffffffffffffffffffff', open: false },
        ],
      },
    );
    const out = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(out).toContain(`Sent for this event, then cancelled or failed`);
    expect(out).toContain(`  ${at('mine.jpg')}`);
    expect(out).toContain(`In the inbox for no event`);
    expect(out).toContain(`  ${at('loose.pdf')}`);
    expect(out).not.toContain('queued.jpg');
    expect(out).not.toContain('theirs.pdf');
  });
});
