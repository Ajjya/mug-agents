import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExpenseLineSchema, type ExpenseLine } from '../../src/domain/event.schema.js';
import { expenseDay } from '../../src/events/expense-daily.js';
import { reportState } from '../../src/events/expense-guards.js';
import { leftBlank, makeReport } from '../../src/events/expense-produce.js';
import { SIGNATURE_PATH, TEMPLATE_PATH } from '../../src/events/expense-workbook.js';
import { reportDone } from '../../src/events/publications.js';
import { sha256, type InboxOwner } from '../../src/events/receipt-files.js';
import { loadRecordContext } from '../../src/events/record-context.js';
import { eventWork, renderWork } from '../../src/events/work-list.js';
import { fakeMerge, fakeRecalculate } from '../support/expense-fakes.js';
import { buildIntake, NOW, seed } from '../support/intake-harness.js';

/** The expense report in the daily run: made once, again only for a difference, and never once it is done. */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);
const OVER = '2026-12-01T18:30:00.000Z';
const ORGANISER = { name: 'Sample', email: 'o@example.org', phone: '+000', postalAddress: 'Rua 1' };

let h: Awaited<ReturnType<typeof buildIntake>>;
let made: number;
let inbox: InboxOwner[];
let organiser: Partial<typeof ORGANISER>;

const receipt = (name: string): string => `private/events/${h.feb._id}/receipts/${name}`;
const row = (over: Partial<ExpenseLine> = {}, file?: string): ExpenseLine => {
  if (file) writeFileSync(join(h.root, receipt(file)), 'a receipt');
  return ExpenseLineSchema.parse({
    date: '2026-12-01',
    merchant: 'SAMPLE MERCADO',
    description: 'snacks',
    category: 'food_beverage',
    currency: 'EUR',
    amountCents: 1230,
    reimbursable: true,
    ...(file
      ? { receipt: { path: receipt(file), lines: [], printedTotal: '12,30', read: 'text_layer' } }
      : {}),
    ...over,
  });
};
const patch = (p: Parameters<typeof h.admin.patch>[1]) => seed(() => h.admin.patch(h.feb._id, p));
const ctx = async () =>
  loadRecordContext(await h.admin.find(h.feb._id), {
    organisations: h.organisations,
    speakers: h.speakers,
    contacts: () => Promise.resolve([]),
    organiser: {},
    timeZone: 'Europe/Lisbon',
    missingFiles: () => [],
  });
const make = async (c: Awaited<ReturnType<typeof ctx>>) => {
  made++;
  return makeReport(
    {
      eventId: c.event._id,
      lines: c.event.expenses ?? [],
      organiser,
      signedOn: '2026-12-16',
      root: h.root,
      merge: fakeMerge,
      recalculate: fakeRecalculate,
    },
    (files) => h.publications.handOverReport(c, files, 'the daily run'),
  );
};
const tick = (days: number): void => {
  h.clock.now = new Date(h.clock.now.getTime() + days * 86_400_000);
};
const run = async () =>
  expenseDay([await ctx()], {
    make,
    blank: () => leftBlank(organiser),
    inbox,
    root: h.root,
    now: h.clock.now,
  });
const said = async (): Promise<string> => (await run()).lines.join('\n');
const outputs = (): string[] => {
  try {
    return readdirSync(join(h.root, 'private', 'events', h.feb._id, 'outputs')).sort();
  } catch {
    return [];
  }
};
const done = async (attached?: string) => {
  const e = await h.admin.find(h.feb._id);
  const entry = reportDone(e, '2026-12-20T00:00:00.000Z', attached);
  await patch({ produced: [entry], handovers: [] });
};

beforeEach(async () => {
  h = await buildIntake();
  made = 0;
  inbox = [];
  organiser = ORGANISER;
  mkdirSync(join(h.root, dirname(TEMPLATE_PATH)), { recursive: true });
  copyFileSync(TEMPLATE_PATH, join(h.root, TEMPLATE_PATH));
  mkdirSync(join(h.root, receipt('')), { recursive: true });
  writeFileSync(join(h.root, SIGNATURE_PATH), PNG);
  await patch({ date: OVER });
});

describe('once', () => {
  it('made the first morning, with its two paths; the next mornings say the same and write nothing', async () => {
    await patch({ expenses: [row({}, 'a.pdf')] });
    const first = await said();
    const files = outputs();
    expect(files).toHaveLength(2);
    expect(first).toContain('Expense report: produced — 2 files waiting to attach\n  /');
    for (const f of files) expect(first).toContain(join('outputs', f));
    expect(first).toContain('1 row, 12.30 EUR');
    for (let i = 0; i < 3; i++) {
      tick(1);
      expect(await said()).toBe(first);
    }
    expect(made).toBe(1);
    expect(outputs()).toEqual(files);
  });

  it('not on the evening itself, nor before, nor for a cancelled or closed event', async () => {
    await patch({ expenses: [row({}, 'a.pdf')], date: h.clock.now.toISOString() });
    tick(0.1);
    expect(await said()).toBe('');
    await patch({ date: OVER, phase: 'cancelled' });
    expect(await said()).toBe('');
    await patch({ phase: 'done', closedAt: NOW.toISOString() });
    expect(await said()).toBe('');
    expect(made).toBe(0);
  });

  it.each([
    ['a receipt arrived', (r: ExpenseLine) => [r, row({ amountCents: 500 }, 'b.pdf')]],
    ['a row was edited', (r: ExpenseLine) => [{ ...r, amountCents: 1500 }]],
  ])(
    'made again when %s: beside the earlier files, which are named and as they were',
    async (_w, next) => {
      const a = row({}, 'a.pdf');
      await patch({ expenses: [a] });
      await run();
      const before = outputs().map((f) => join(h.root, 'private/events', h.feb._id, 'outputs', f));
      const bytes = before.map((f) => readFileSync(f));
      tick(1);
      await patch({ expenses: next(a) });
      const t = await said();
      expect(made).toBe(2);
      expect(outputs()).toHaveLength(4);
      expect(before.map((f) => readFileSync(f))).toEqual(bytes);
      expect(t).toContain('What changed: ');
      for (const f of before) expect(t).toContain(f);
      tick(1);
      // For as long as it waits, not only that morning.
      for (const f of before) expect(await said()).toContain(f);
      expect(made).toBe(2);
    },
  );

  it('a reason recorded turns a refusal into a report', async () => {
    await patch({ expenses: [row({}, 'a.pdf'), row()] });
    const t = await said();
    expect(t).toContain(
      'Expense report: not produced\n  • row 2: SAMPLE MERCADO 12.30 EUR, 2026-12-01 — no receipt, and no reason recorded',
    );
    expect(t).toContain(
      `npm run event -- expense ${h.feb._id} set --at 2 --field no-receipt-reason --value`,
    );
    expect(outputs()).toEqual([]);
    await patch({ expenses: [row({}, 'a.pdf'), row({ noReceiptReason: 'paid cash' })] });
    expect(await said()).toContain('Expense report: produced — 2 files');
  });
});

describe('recorded as done: nothing is made, whatever arrives', () => {
  it('is silent; a late receipt is said, with what was attached, and only the command makes a new one', async () => {
    const a = row({}, 'a.pdf');
    await patch({ expenses: [a] });
    await run();
    await done();
    expect(await said()).toBe('');
    const files = outputs();
    await patch({ expenses: [a, row({ amountCents: 500 }, 'late.pdf')] });
    for (let i = 0; i < 2; i++) {
      tick(1);
      const t = await said();
      expect(t).toContain('and the record has changed since\n  • row 2 added');
      for (const f of files) expect(t).toContain(f);
      expect(t).toContain(`npm run event -- expense ${h.feb._id} produce`);
    }
    expect([made, outputs()]).toEqual([1, files]);
    const w = eventWork(await ctx(), h.clock.now);
    expect(renderWork(w ? [w] : [], undefined).join('\n')).toContain(
      '• expense report: attached, and the record has changed since',
    );

    // The command: a new one waits, and the daily run leaves that alone too.
    await make(await ctx());
    expect((await h.publications.waiting()).map((x) => x.output)).toEqual(['expense_report']);
    await patch({ expenses: [a] });
    expect(await said()).toContain('! The record has changed since');
    expect(made).toBe(2);
    await patch({ expenses: [a, row({ amountCents: 500 }, 'late.pdf')] });
    await done();
    expect(await said()).toBe('');
  });

  it('the one attached may be an earlier one: named, it is what is compared', async () => {
    const a = row({}, 'a.pdf');
    await patch({ expenses: [a] });
    await run();
    const form = outputs().find((f) => f.endsWith('.xlsx')) ?? '';
    tick(1);
    await patch({ expenses: [a, row({ amountCents: 500 }, 'b.pdf')] });
    await run();
    const e = await h.admin.find(h.feb._id);
    expect(() => reportDone(e, OVER, 'other.xlsx')).toThrow(/is not a report that waits/);
    await done(form);
    const t = await said();
    expect(t).toContain('• row 2 added');
    expect(t).toContain(form);
    expect(made).toBe(2);
  });

  it('recorded with no report here: later rows are still seen', async () => {
    await done();
    expect(await said()).toBe('');
    await patch({ expenses: [row({}, 'a.pdf')] });
    expect(await said()).toContain('the record has changed since');
    expect(made).toBe(0);
  });
});

describe('what the checks cannot see is said beside the files', () => {
  it('a receipt not answered yet, a blank on the form, and a receipt put in the folder by hand', async () => {
    organiser = { ...ORGANISER, phone: '' };
    inbox = [
      { file: 'x.pdf', eventId: h.feb._id, open: true },
      { file: 'y.pdf', eventId: h.feb._id, open: false },
    ];
    await patch({ expenses: [row({}, 'a.pdf')] });
    await run();
    writeFileSync(join(h.root, receipt('stray.pdf')), 'x');
    const t = await said();
    expect(t).toContain('! NOT in it: 1 receipt you sent the bot');
    expect(t).toContain('! Left blank on the form: phone number: ORGANISER_PHONE');
    expect(t).toMatch(/! Since it was made: a receipt with no row: .*stray\.pdf/);
    expect(made).toBe(1);
  });

  it('one event that fails does not stop the next', async () => {
    await patch({ expenses: [row({}, 'a.pdf')] });
    const c = await ctx();
    let n = 0;
    const r = await expenseDay([c, c], {
      make: (x) => (n++ === 0 ? Promise.reject(new Error('disk full')) : make(x)),
      blank: () => [],
      inbox,
      root: h.root,
      now: h.clock.now,
    });
    expect(r.failed.join()).toMatch(/disk full/);
    expect(r.lines.join('\n')).toContain('produced — 2 files');
  });
});

describe('the record is read again before a file is stored', () => {
  it('it cannot be read: no file, and the next morning makes one pair', async () => {
    await patch({ expenses: [row({}, 'a.pdf')] });
    const before = await ctx();
    const down = vi.spyOn(h.admin, 'find').mockRejectedValue(new Error('no database'));
    const d = { make, blank: () => [], inbox, root: h.root, now: h.clock.now };
    expect((await expenseDay([before], d)).failed.join()).toContain('no database');
    expect(outputs()).toEqual([]);
    down.mockRestore();
    tick(1);
    expect(await said()).toContain('produced — 2 files');
    expect(outputs()).toHaveLength(2);
  });

  it('it cannot be written after that: the files that stay are named', async () => {
    await patch({ expenses: [row({}, 'a.pdf')] });
    vi.spyOn(h.admin, 'patch').mockRejectedValueOnce(new Error('no database'));
    const r = await run();
    expect(outputs()).toHaveLength(2);
    for (const f of outputs()) expect(r.failed.join()).toContain(f);
  });

  it('recorded as done while it was being made: it stays done, and nothing waits', async () => {
    await patch({ expenses: [row({}, 'a.pdf')] });
    const before = await ctx();
    await done();
    const r = await expenseDay([before], {
      make,
      blank: () => [],
      inbox,
      root: h.root,
      now: h.clock.now,
    });
    expect(r.failed.join()).toContain('recorded as done while');
    expect(outputs()).toEqual([]);
    expect((await h.admin.find(h.feb._id)).handovers ?? []).toEqual([]);
  });

  it('closed while it was being made: no file, and nothing waits', async () => {
    await patch({ expenses: [row({}, 'a.pdf')] });
    const before = await ctx();
    await patch({ closedAt: NOW.toISOString() });
    const r = await expenseDay([before], {
      make,
      blank: () => [],
      inbox,
      root: h.root,
      now: h.clock.now,
    });
    expect(r.failed.join()).toContain('closed while');
    expect(outputs()).toEqual([]);
    expect((await h.admin.find(h.feb._id)).handovers ?? []).toEqual([]);
  });
});

describe('a refusal says what to do', () => {
  it('no row at all: what to send the bot, how to say there was nothing, and a draft not accepted', async () => {
    const t = await said();
    expect(t).toContain('Send its receipts to the bot, as files, and pick this event if it asks');
    expect(t).toContain(`npm run event -- produced ${h.feb._id} --what expense_report`);
    expect(t).not.toContain('draft');
    const read = (total: string, amountCents: number) => ({
      file: '/x.pdf',
      read: 'text_layer',
      printedTotal: total,
      flags: [],
      rows: [
        {
          date: '2026-12-01',
          merchant: 'SAMPLE MERCADO',
          description: 'snacks',
          category: 'food_beverage',
          categoryRule: 'sample',
          currency: 'EUR',
          amountCents,
          reimbursable: true,
          lines: [],
          flags: [],
        },
      ],
    });
    const draft = (...receipts: unknown[]): void => {
      writeFileSync(
        join(h.root, receipt('draft.json')),
        JSON.stringify({ eventId: h.feb._id, createdAt: '2026-12-02', receipts }),
      );
    };
    draft(read('12,30', 1230), read('5,00', 500));
    expect(await said()).toContain(`npm run event -- expense ${h.feb._id} accept`);
    await patch({ expenses: [row({}, 'a.pdf')] });
    expect(await said()).toMatch(/produced — 2 files[\s\S]*! NOT in it: 1 row of a receipts draft/);
    // Only read again: everything in it is on the record.
    draft(read('12,30', 1230));
    expect(await said()).not.toContain('draft');
    // The same file, read differently the second time.
    draft({ ...read('1,23', 123), sha256: sha256(join(h.root, receipt('a.pdf'))) });
    expect(await said()).not.toContain('draft');
  });
});

describe('the list, which also goes to Telegram', () => {
  const list = async (): Promise<string> => {
    const c = await ctx();
    const w = eventWork(c, h.clock.now, reportState(c.event, h.root));
    return renderWork(w ? [w] : [], undefined).join('\n');
  };
  it('a refused report is yours to put right, with no name, amount or file; a made one can be done now', async () => {
    writeFileSync(join(h.root, receipt('stray.pdf')), 'x');
    await patch({ expenses: [row({}, 'a.pdf')] });
    const t = await list();
    expect(t).toMatch(/Waiting on you[\s\S]*• expense report: not produced, 1 thing to put right/);
    expect(t).not.toMatch(/SAMPLE|12\.30|stray/);
  });
  it('made again, it is a new line', async () => {
    const keys = async () =>
      eventWork(await ctx(), h.clock.now)?.now.find((l) => l.output === 'expense_report')?.keys;
    await patch({ expenses: [row({}, 'a.pdf')] });
    await run();
    expect(await list()).toMatch(
      /Can be done now[\s\S]*• expense report: produced, 2 files waiting/,
    );
    const was = await keys();
    tick(1);
    await patch({ expenses: [row({ amountCents: 1 }, 'a.pdf')] });
    await run();
    expect(await keys()).not.toEqual(was);
  });
});
