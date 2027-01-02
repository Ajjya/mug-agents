import { describe, expect, it } from 'vitest';
import type { Event, EventInput } from '../../src/domain/event.schema.js';
import type { NotePayload, ReceiptPayload } from '../../src/domain/proposal.schema.js';
import { readClosing } from '../../src/events/closing.js';
import { readiness, renderReadiness } from '../../src/events/readiness.js';
import { loadRecordContext } from '../../src/events/record-context.js';
import { renderShow } from '../../src/events/record-view.js';
import { workList } from '../../src/events/work-list.js';
import type { ReceiptRead } from '../../src/intake/receipt/receipt.js';
import {
  buildIntake,
  msg,
  NULLS,
  seed,
  TZ,
  type IntakeOptions,
} from '../support/intake-harness.js';

/** Closing an event from the bot, in one sentence, and the way back. NOW is 16 December 2026. */

const FILES = { missingFiles: () => [] };

async function world(o: IntakeOptions = {}) {
  const h = await buildIntake(o);
  const event = (over: Partial<EventInput>) =>
    seed(() =>
      h.admin.create({
        title: 'An event',
        phase: 'done',
        coHostOrganisationIds: [],
        agenda: [],
        ...over,
      }),
    );
  const march = await event({ title: 'Spring of indexes', date: '2026-03-19T18:30:00.000Z' });
  const november = await event({
    title: 'Autumn of queues',
    phase: 'published',
    date: '2026-11-04T18:30:00.000Z',
    produced: [{ output: 'announcement', on: '2026-10-20T10:00:00.000Z' }],
  });
  let update = 100;
  const say = async (text: string): Promise<string> => {
    await h.bot.handle(msg(update++, text));
    return h.api.sent.at(-1)?.text ?? '';
  };
  const ctx = async (e: Event) =>
    loadRecordContext(await h.admin.find(e._id), {
      organisations: h.organisations,
      speakers: h.speakers,
      contacts: () => Promise.resolve([]),
      organiser: {},
      timeZone: TZ,
      ...FILES,
    });
  const list = async (): Promise<string[]> =>
    (
      await workList({
        events: () => h.admin.list(),
        context: ctx,
        receipts: () => ({ draftPending: false }),
        now: h.clock.now,
      })
    ).map((w) => w.heading);
  const missing = async (e: Event): Promise<string> => {
    const c = await ctx(e);
    return renderReadiness(readiness(c, h.clock.now), c);
  };
  const view = async (id: string): Promise<string> => {
    const p = await h.intake.get(id);
    return p ? (await h.intake.view(p)).text : '';
  };
  return { ...h, view, event, march, november, say, ctx, list, missing };
}

describe('the sentence', () => {
  it.each([
    ['close the 4 November event', { verb: 'close', when: { day: 4, month: 11 } }],
    ['Close 19 March.', { verb: 'close', when: { day: 19, month: 3 } }],
    ['close november 4th', { verb: 'close', when: { day: 4, month: 11 } }],
    [
      'close the 4th of Nov 2026 meetup',
      { verb: 'close', when: { day: 4, month: 11, year: 2026 } },
    ],
    ['close 2026-11-04', { verb: 'close', when: { day: 4, month: 11, year: 2026 } }],
    ['open the March event', { verb: 'open', when: { month: 3 } }],
    ['reopen 19 March', { verb: 'open', when: { day: 19, month: 3 } }],
  ])('%s', (text, want) => {
    expect(readClosing(text)).toMatchObject(want);
  });

  it('anything more than a verb and an event is a note, and changes nothing', async () => {
    const w = await world();
    for (const t of [
      'open the doors at 18:00 on 4 November',
      'close the venue deal by 4 November',
      'Open bar on 19 March',
      'we close 4 November',
      'close the 4 November event and open the March one',
    ])
      await w.say(t);
    expect(w.extracted).toHaveLength(5);
    expect((await w.admin.list()).some((e) => e.closedAt !== undefined)).toBe(false);
  });
});

describe('closed: off the list, and nothing is deleted', () => {
  it('both past events closed, the list is February alone; the record differs by one field', async () => {
    const w = await world();
    expect(await w.list()).toHaveLength(3);
    const before = await w.admin.find(w.november._id);
    const answer = await w.say('close the 4 November event');
    expect(answer).toContain('Closed: Autumn of queues (4 November 2026).');
    expect(answer).toContain('Send: open the 4 November 2026 event');
    await w.say('close 19 March');
    expect(await w.list()).toEqual(['23 February, in 9 weeks']);
    const { closedAt, version, updatedAt: _u, ...rest } = await w.admin.find(w.november._id);
    const { version: was, updatedAt: _v, ...same } = before;
    expect(closedAt).toBe(w.clock.now.toISOString());
    expect(version).toBe(was + 1);
    expect(rest).toEqual(same);
    expect(w.extracted).toEqual([]);
    expect(await w.all()).toEqual([]);
  });

  it('`missing` and `show` say it is closed, with what was done', async () => {
    const w = await world();
    await w.say('close the November event');
    await w.say('close the March event');
    expect(await w.missing(w.november)).toBe(
      'This event is closed, since 16 December 2026: it happened, and nothing more is owed for it.\n\nAnnouncement post: done (2026-10-20)',
    );
    expect(await w.missing(w.march)).toMatch(/^This event is closed, since 16 December 2026/);
    expect(renderShow(await w.ctx(w.november))).toContain('published, closed 2026-12-16, version');
  });

  it('the sentence in the answer opens it, exactly as it was', async () => {
    const w = await world();
    const before = await w.list();
    const undo = /Send: (.*)$/.exec(await w.say('close 4 November'))?.[1] ?? '';
    expect(await w.say(undo)).toContain('Open again: Autumn of queues');
    const e = await w.admin.find(w.november._id);
    expect(e).not.toHaveProperty('closedAt');
    expect(e.phase).toBe('published');
    expect(await w.list()).toEqual(before);
  });

  it('by its title; and with two on one day, the way back is the title', async () => {
    const w = await world();
    await w.event({ title: 'The Lisbon Meetup!', date: '2026-11-04T10:00:00.000Z' });
    expect(await w.say('close 4 November')).toMatch(/^Which one\? .* or The Lisbon Meetup!/);
    const answer = await w.say('close the lisbon meetup');
    const undo = /Send: (.*)$/.exec(answer)?.[1] ?? '';
    expect(undo).toBe('open The Lisbon Meetup!');
    expect(await w.say(undo)).toContain('Open again: The Lisbon Meetup!');
  });
});

describe('refused, and why', () => {
  it('a future event, one that is today, a cancelled one, one already closed, one not closed', async () => {
    const w = await world();
    expect(await w.say('close the February event')).toContain('cancelled, not closed');
    await w.event({ title: 'Tonight', date: w.clock.now.toISOString(), phase: 'published' });
    expect(await w.say('close the 16 December event')).toContain('can be closed from tomorrow');
    await w.event({ title: 'Off', date: '2026-06-02T18:00:00.000Z', phase: 'cancelled' });
    expect(await w.say('close 2 June')).toContain('is cancelled: it never happened');
    expect(await w.say('open 19 March')).toContain('is not closed');
    await w.say('close 19 March');
    expect(await w.say('close 19 March')).toContain('already closed, since 16 December 2026');
    expect((await w.admin.list()).filter((e) => e.closedAt !== undefined)).toHaveLength(1);
  });

  it('no such event is said; two years are asked about; a closed one does not stand in the way', async () => {
    const w = await world();
    expect(await w.say('close the 5 November event')).toContain('I know no event on "5 November"');
    expect(await w.say('close the Kafka event')).toContain('I know no event called "Kafka"');
    await w.event({ title: 'The year before', date: '2025-11-04T18:30:00.000Z' });
    expect(await w.say('close 4 November')).toContain('the day with its year');
    expect(await w.say('close 4 November 2025')).toContain('Closed: The year before');
    expect(await w.say('close 4 November')).toContain('Closed: Autumn of queues');
  });
});

describe('what comes late for a closed event is kept, and it is said', () => {
  const READ: ReceiptRead = {
    read: 'text_layer',
    row: {
      date: '2026-03-19',
      merchant: 'SAMPLE MERCADO',
      description: 'snacks',
      category: 'food_beverage',
      currency: 'EUR',
      amountCents: 1230,
      categoryRule: 'groceries',
      reimbursable: true,
      lines: [],
      flags: [],
    },
    reading: {
      merchant: 'SAMPLE MERCADO',
      date: '2026-03-19',
      total: '12,30',
      currency: 'EUR',
      lines: [],
    },
    flags: [],
  };

  it('a receipt: matched by its day, shown as closed, written; the event stays closed and off the list', async () => {
    const w = await world({ receipt: READ });
    await w.say('close 19 March');
    const list = await w.list();
    const r = await w.intake.submitReceipt({
      bytes: Buffer.from('%PDF-1.4 sample'),
      surface: 'web',
      origin: { surface: 'web', clientId: 'late-receipt' },
      receivedAt: w.clock.now.toISOString(),
      sentAs: 'file',
    });
    const id = r.proposal?._id ?? '';
    const p = await w.intake.process(id);
    expect(p?.eventId).toBe(w.march._id);
    expect(await w.view(id)).toContain('Spring of indexes (19 March, closed)');
    await w.web(id, { t: 'confirm', to: true });
    const done = (await w.web(id, { t: 'write' })).proposal;
    expect(done?.state).toBe('written');
    expect((done?.payload as ReceiptPayload).file).toContain(w.march._id);
    expect(await w.view(id)).toContain('This event is closed, and stays closed');
    const e = await w.admin.find(w.march._id);
    expect(e.expenses).toHaveLength(1);
    expect(e.closedAt).toBeDefined();
    expect(await w.list()).toEqual(list);
  });

  it('a note that names it is asked about, never taken for it; Yes, and it is written there', async () => {
    const w = await world({
      extraction: { ...NULLS, event_date: '19 March', capacity: '60 people' },
    });
    await w.say('close 19 March');
    const asked = await w.say('We were 60 people on 19 March');
    expect(asked).toContain('Is this note about Spring of indexes (19 March, closed)?');
    const [p] = await w.all();
    const n = p?.payload as NotePayload;
    expect(n.candidates.map((c) => c.title)).toEqual([
      'Spring of indexes',
      'Vector search in production',
    ]);
    await w.tap(900, p?._id ?? '', { t: 'yes', candidate: 0 });
    expect(w.api.last()).toContain('Event: Spring of indexes (19 March, closed)');
  });

  it('a venue or a speaker it shares with the next event does not point at it', async () => {
    const w = await world({ extraction: { ...NULLS, venue_name: 'NORVELA' } });
    await seed(() => w.admin.patch(w.march._id, { notes: 'NORVELA hosted' }));
    await w.say('close 19 March');
    expect(await w.say('NORVELA is confirmed')).toContain('Event: Vector search in production');
  });

  it('a thank-you published late is recorded; a new text for it is refused until it is open', async () => {
    const w = await world();
    await w.say('close 4 November');
    const url = 'https://example.org/thanks';
    expect(await w.say(`The November thank-you post is published, ${url}`)).toContain(
      'That event is closed, and stays closed.',
    );
    expect((await w.admin.find(w.november._id)).produced?.map((x) => x.output)).toEqual([
      'announcement',
      'thank_you_post',
    ]);
    // Of the one event still open, without its month: the closed one is not asked about.
    expect(await w.say(`The thank-you post is published, ${url}`)).toContain(
      'of Spring of indexes',
    );
    // Both closed, and no month said: it asks which, and does not say that it knows none.
    await w.say('close 19 March');
    expect(await w.say(`The thank-you post is published, ${url}`)).toMatch(
      /^Which event\? .*Spring of indexes.*\nNothing was marked/,
    );
    await expect(
      w.publications.handOver(
        await w.ctx(w.november),
        { output: 'thank_you_post', text: 'x' },
        'gen',
      ),
    ).rejects.toThrow('the event is closed, since 16 December 2026');
  });

  it("the chat's route records nothing for it, not even a text that waited, and says who can", async () => {
    const w = await world();
    const waits = {
      output: 'thank_you_post' as const,
      at: '2026-12-15T10:00:00.000Z',
      text: 'x.md',
    };
    await seed(() => w.admin.patch(w.march._id, { handovers: [waits] }));
    await w.say('close 19 March');
    const before = await w.admin.find(w.march._id);
    const err: unknown = await w.publications
      .markPublishedFromChat(
        { eventId: w.march._id, output: 'thank_you_post', url: 'https://example.org/thanks' },
        { via: 'agent', source: { kind: 'agent', name: 'the publishing chat' } },
      )
      .catch((e: unknown) => e);
    expect((err as Error).message).toMatch(
      /the event is closed, since 16 December 2026\. Nothing was recorded\..* the organiser tells the bot/,
    );
    expect((err as Error).message).not.toContain('open');
    expect(await w.admin.find(w.march._id)).toEqual(before);
  });
});
