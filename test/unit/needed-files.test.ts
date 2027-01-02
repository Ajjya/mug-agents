import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { DeckService } from '../../src/deck/deck.service.js';
import { deckDay } from '../../src/deck/deck-daily.js';
import type { ExpenseLine } from '../../src/domain/event.schema.js';
import { SIGNATURE_PATH, TEMPLATE_PATH } from '../../src/events/expense-workbook.js';
import { missingFiles } from '../../src/events/needed-files.js';
import { readiness, renderReadiness, type Readiness } from '../../src/events/readiness.js';
import type { RecordContext } from '../../src/events/record-view.js';
import { deckContext } from '../support/deck-fixtures.js';

/** A file an output cannot be made without blocks that output, and nothing else. */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PATHS = { DECK_KIT: 'private/kit.pptx', DECK_PYTHON: 'private/python', DECK_SOFFICE: 'so' };
const AFTER = new Date('2027-03-10T12:00:00Z');
const BEFORE = new Date('2027-02-10T12:00:00Z');
const LINE: ExpenseLine = {
  date: '2027-03-02',
  merchant: 'Bakery',
  description: 'pizzas',
  category: 'food_beverage',
  amountCents: 1000,
  currency: 'EUR',
  reimbursable: true,
  noReceiptReason: 'paid cash',
};

let root: string;
const put = (path: string, bytes: Buffer = Buffer.from('x')): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), bytes);
};
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'needed-files-'));
  put(SIGNATURE_PATH, PNG);
  for (const p of [TEMPLATE_PATH, ...Object.values(PATHS)]) put(p);
});

const withFiles = (over: Parameters<typeof deckContext>[0] = {}): RecordContext => ({
  ...deckContext(over),
  missingFiles: missingFiles(root, PATHS),
});
const of = (ctx: RecordContext, now: Date, consumer: string): Readiness => {
  const r = readiness(ctx, now).find((x) => x.consumer === consumer);
  if (!r) throw new Error(`no ${consumer}`);
  return r;
};

describe('a missing file blocks its output', () => {
  it('with every file there, nothing is missing', () => {
    expect(missingFiles(root, PATHS)).toEqual([]);
  });

  it('the signature: the expense report is blocked, yours, and says where it goes; no other output is', () => {
    const before = readiness(withFiles({ expenses: [LINE] }), AFTER);
    rmSync(join(root, SIGNATURE_PATH));
    const ctx = withFiles({ expenses: [LINE] });
    const report = of(ctx, AFTER, 'Expense report');
    expect(report).toMatchObject({
      state: 'blocked',
      blockedBy: [{ short: 'your signature', owner: 'you' }],
    });
    expect(renderReadiness([report], ctx)).toContain(
      'Expense report: blocked on your signature\n  The event was 8 days ago, on 2 March.\n  - private/signature.png: put an image of your signature there; a photo (signature.jpg, signature.heic) will do, and is converted [yours]',
    );
    const others = (l: Readiness[]) => l.filter((r) => r.consumer !== 'Expense report');
    expect(others(readiness(ctx, AFTER))).toEqual(others(before));
  });

  it('is said before the event too, beside the event day', () => {
    rmSync(join(root, SIGNATURE_PATH));
    const report = of(withFiles(), BEFORE, 'Expense report');
    expect(report.state === 'blocked' && report.blockedBy.map((b) => b.short)).toEqual([
      'the event day',
      'receipts',
      'your signature',
    ]);
  });

  it('a file that is no image is as good as none, and a signature put there counts at once, also a photo', () => {
    put(SIGNATURE_PATH, Buffer.from('not an image'));
    expect(missingFiles(root, PATHS)[0]?.need.what).toContain(
      'private/signature.png is not an image',
    );
    put('private/signature.JPG', Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    expect(missingFiles(root, PATHS)).toEqual([]);
  });

  it('a report already made does not need the files again', () => {
    rmSync(join(root, SIGNATURE_PATH));
    const handovers = [
      { output: 'expense_report' as const, at: AFTER.toISOString(), files: { form: 'a' } },
    ];
    expect(of(withFiles({ expenses: [LINE], handovers }), AFTER, 'Expense report').state).toBe(
      'produced',
    );
  });

  it('each file blocks the output that is made with it', () => {
    rmSync(root, { recursive: true });
    expect(missingFiles(root, PATHS).map((f) => [f.output, f.need.short])).toEqual([
      ['Expense report', 'your signature'],
      ['Expense report', 'the blank form'],
      ['Expense report', 'LibreOffice'],
      ['Event deck', 'the design kit'],
      ['Event deck', "the deck tool's Python"],
    ]);
  });

  it('no design kit: the deck is blocked, named once, and the daily run does not fail or try to build', async () => {
    rmSync(join(root, PATHS.DECK_KIT));
    const ctx = withFiles();
    expect(of(ctx, BEFORE, 'Event deck')).toMatchObject({
      state: 'blocked',
      blockedBy: [{ short: 'the design kit' }],
    });
    const deck: Pick<DeckService, 'build' | 'readBack'> = {
      readBack: () => [],
      build: () => Promise.reject(new Error('must not be called')),
    };
    const day = await deckDay([ctx], deck, { get: () => undefined, set: () => undefined }, BEFORE);
    expect(day).toMatchObject({ failed: [], asks: 0 });
    expect(day.lines[0]).toContain('the deck is blocked on the design kit');
    expect(day.lines[1]).toContain('private/kit.pptx: put the design kit there');
  });
});
