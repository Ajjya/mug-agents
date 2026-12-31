import { describe, expect, it } from 'vitest';
import type { Event } from '../../src/domain/event.schema.js';
import type { NotePayload } from '../../src/domain/proposal.schema.js';
import { StaleProposalError } from '../../src/intake/note/apply.js';
import { decodeAction, encodeAction, PHOTO_HINT } from '../../src/telegram/bot.js';
import { MIN_PHOTO_LINES, photoLines } from '../../src/intake/receipt/receipt.js';
import {
  buildIntake,
  EPOCH,
  message,
  msg,
  NOW,
  NULLS,
  OWNER,
  seed,
  tapData,
} from '../support/intake-harness.js';

/**
 * M6's behaviour, kept, with Telegram as a transport (M7): every case drives the bot, and the bot drives the intake
 * service. Plus what M7 adds: a version on every button, the page's changes shown here, and receipts.
 */

const STRANGER = 777;
/** Built at run time: no tracked file may hold a bank detail (test/unit/no-bank-details.test.ts). */
const IBAN = ['PT50', '0002', '0123', '1234', '5678', '9015', '4'].join(' ');

const note = (p: { payload: unknown } | undefined): NotePayload =>
  (p?.payload ?? { fields: [] }) as NotePayload;

describe('only the owner, in a private chat', () => {
  it('a message from anyone else is ignored: no reply, nothing stored, no model call', async () => {
    const s = await buildIntake({ extraction: { ...NULLS, capacity: '60' } });
    await s.bot.handle(msg(1, 'NORVELA fits 60', STRANGER));
    await s.bot.handle({
      update_id: 2,
      message: {
        message_id: 2,
        date: EPOCH,
        chat: { id: OWNER, type: 'group' },
        from: { id: OWNER },
        text: 'NORVELA fits 60',
      },
    });
    expect(s.api.sent).toEqual([]);
    expect(s.extracted).toEqual([]);
    expect(await s.all()).toEqual([]);
  });

  it('a button pressed by anyone else is ignored, not even answered', async () => {
    const s = await buildIntake({
      extraction: { ...NULLS, capacity: 'fits 60', venue_name: 'NORVELA' },
    });
    await s.bot.handle(msg(1, 'NORVELA fits 60'));
    const [p] = await s.all();
    await s.tap(2, p?._id ?? '', { t: 'toggle', field: 0, to: true }, STRANGER);
    expect(s.api.answers).toEqual([]);
    expect(note((await s.all())[0]).fields[0]?.confirmed).toBe(false);
  });
});

describe('what is still unanswered is asked again by the daily run', () => {
  const X = { ...NULLS, capacity: 'fits 60 people', venue_name: 'NORVELA' };

  it('sent again whole, with buttons that work; the old message says it moved', async () => {
    const s = await buildIntake({ extraction: X });
    await s.bot.handle(msg(1, 'NORVELA fits 60 people'));
    const first = s.api.sent[0];
    expect(await s.bot.askAgain()).toBe(1);
    expect(s.api.sent).toHaveLength(2);
    expect(s.api.sent[1]).toMatchObject({ text: first?.text, keyboard: first?.keyboard });
    expect(s.api.edits.at(-1)?.text).toMatch(/^Still waiting for your answer/);
    const [p] = await s.all();
    await s.tap(2, p?._id ?? '', { t: 'answer', question: 0, option: 1 });
    expect(s.api.answers.at(-1) ?? '').not.toContain('changed elsewhere');
    expect(s.api.edits.at(-1)?.text).toContain('capacity: 60');
  });

  it('not one this run made, one answered, one with nothing to write, or one too old to answer', async () => {
    const s = await buildIntake({ extraction: X });
    await s.bot.handle(msg(1, 'NORVELA fits 60 people'));
    const id = (await s.all())[0]?._id ?? '';
    expect(await s.bot.askAgain([id])).toBe(0);
    s.clock.now = new Date(NOW.getTime() + 25 * 3_600_000);
    expect(await s.bot.askAgain()).toBe(0);
    s.clock.now = NOW;
    await s.tap(2, id, { t: 'cancel' });
    expect(await s.bot.askAgain()).toBe(0);

    const empty = await buildIntake({ extraction: NULLS });
    await empty.bot.handle(msg(1, 'NORVELA said hello'));
    expect((await empty.all())[0]?.state).toBe('pending');
    expect(await empty.bot.askAgain()).toBe(0);
  });
});

describe('a note becomes a proposal, and only confirmed fields are written', () => {
  const X = { ...NULLS, capacity: 'fits 60 people', venue_name: 'NORVELA' };
  const NOTE = 'NORVELA fits 60 people, all agreed';

  it('matched by the event notes, shown with each span, nothing written before Write', async () => {
    const s = await buildIntake({ extraction: X });
    await s.bot.handle(msg(1, NOTE));
    expect(s.extracted).toEqual([NOTE]);
    const shown = s.api.sent[0]?.text ?? '';
    expect(shown).toContain('Event: Vector search in production (23 February)');
    expect(shown).toContain('its notes mention "NORVELA"');
    expect(shown).toContain('"NORVELA" is not a stored organisation. Add it');
    expect(shown).not.toContain('capacity: 60');
    const [p] = await s.all();
    await s.tap(2, p?._id ?? '', { t: 'answer', question: 0, option: 1 });
    expect(s.api.last()).toContain('capacity: 60');
    expect(s.api.last()).toContain('from your words: "fits 60 people"');
    expect(s.api.last()).not.toContain('venue: NORVELA');
    expect((await s.admin.find(s.feb._id)).capacity).toBeUndefined();
  });

  it('confirm one field, Write: only that field is written, with the note as its source', async () => {
    const s = await buildIntake({ extraction: X });
    await s.bot.handle(msg(1, NOTE));
    const [p] = await s.all();
    const id = p?._id ?? '';
    const i = note(p).fields.findIndex((f) => f.key === 'capacity');
    await s.tap(2, id, { t: 'toggle', field: i, to: true });
    await s.tap(3, id, { t: 'write' });
    const e = await s.admin.find(s.feb._id);
    expect(e.capacity).toEqual({
      value: 60,
      source: { kind: 'note', proposalId: id, quote: 'fits 60 people', surface: 'telegram' },
    });
    expect(e.venueOrganisationId).toBeUndefined();
    expect((await s.all())[0]?.state).toBe('written');
    expect(s.api.last()).toContain('Written to Vector search in production');
  });

  it('Write with nothing confirmed writes nothing', async () => {
    const s = await buildIntake({ extraction: X });
    await s.bot.handle(msg(1, NOTE));
    const [p] = await s.all();
    await s.tap(2, p?._id ?? '', { t: 'write' });
    expect(s.applied).toEqual([]);
    expect(s.api.answers.at(-1)).toContain('Nothing confirmed');
  });

  it('a button SETS a state; the same button handled twice is refused the second time, the state kept', async () => {
    const s = await buildIntake({ extraction: X });
    await s.bot.handle(msg(1, NOTE));
    const [p] = await s.all();
    const data = await s.cb(p?._id ?? '', { t: 'toggle', field: 0, to: true });
    await s.bot.handle(tapData(2, data));
    await s.bot.handle(tapData(2, data));
    expect(note((await s.all())[0]).fields[0]?.confirmed).toBe(true);
    expect(s.api.answers.at(-1)).toContain('changed elsewhere');
  });

  it('the same update handled twice stores one note and replies once', async () => {
    const s = await buildIntake({ extraction: X });
    await s.bot.handle(msg(1, NOTE));
    await s.bot.handle(msg(1, NOTE));
    expect(await s.all()).toHaveLength(1);
    expect(s.api.sent).toHaveLength(1);
    expect(s.extracted).toHaveLength(1);
  });

  it('a record changed since the proposal is not written over', async () => {
    const s = await buildIntake({ extraction: X });
    await s.bot.handle(msg(1, NOTE));
    const [p] = await s.all();
    await s.tap(2, p?._id ?? '', { t: 'toggle', field: 0, to: true });
    await seed(() => s.admin.patch(s.feb._id, { city: 'Lisbon' }));
    await s.tap(3, p?._id ?? '', { t: 'write' });
    expect((await s.admin.find(s.feb._id)).capacity).toBeUndefined();
    expect(s.api.last()).toBe(new StaleProposalError().message);
  });

  it('a note more than a day old is not written', async () => {
    const s = await buildIntake({ extraction: X });
    await s.bot.handle({
      ...msg(1, NOTE),
      message: message(1, NOTE, { date: EPOCH - 2 * 86_400 }),
    });
    const [p] = await s.all();
    await s.tap(2, p?._id ?? '', { t: 'toggle', field: 0, to: true });
    expect(s.api.answers.at(-1)).toBe('Expired.');
    expect((await s.all())[0]?.state).toBe('cancelled');
  });
});

describe('dry: a preview from the real model and record, storing and sending nothing', () => {
  it('shows the spans, the match and the fields; no note, no message, no write', async () => {
    const s = await buildIntake({
      extraction: { ...NULLS, capacity: 'fits 60 people', venue_name: 'NORVELA' },
    });
    const text = await s.intake.preview('NORVELA fits 60 people', NOW);
    expect(text).toContain('capacity: "fits 60 people"');
    expect(text).toContain('Matched by its notes mention "NORVELA"');
    expect(text).toContain('☐ capacity: 60');
    expect(await s.all()).toEqual([]);
    expect(s.api.sent).toEqual([]);
    expect(s.applied).toEqual([]);
  });
});

describe('a short note: one question at a time, each one tap', () => {
  it('"February" -> the only upcoming February event, Yes; then each open question, then the fields', async () => {
    const s = await buildIntake({
      extraction: {
        ...NULLS,
        event_date: 'February',
        co_host: 'Lisbon Python',
        start_time: '6:30',
      },
    });
    await s.bot.handle(msg(1, 'Lisbon Python co-hosts the February meetup, doors 6:30'));
    expect(s.api.sent[0]?.text).toContain(
      'Is this note about Vector search in production (23 February)?',
    );
    expect(s.api.sent[0]?.text).toContain('23 February is the only upcoming February event');
    const [p] = await s.all();
    const id = p?._id ?? '';
    await s.tap(2, id, { t: 'yes', candidate: 0 });
    expect(s.api.last()).toContain('"6:30" -> 18:30?');
    expect(s.api.last()).not.toContain('Lisbon Python');
    await s.tap(3, id, { t: 'answer', question: 0, option: 0 });
    expect(s.api.last()).toContain(
      '"Lisbon Python" is not a stored organisation. Add it, as a co-host?',
    );
    await s.tap(4, id, { t: 'answer', question: 1, option: 0 });
    expect(s.api.last()).toContain('What is Lisbon Python?');
    await s.tap(5, id, { t: 'answer', question: 2, option: 0 });
    const summary = s.api.last();
    expect(summary).toContain('✓ co-host: Lisbon Python (a new organisation, a user group)');
    expect(summary).toContain('✓ start time: 18:30');
    await s.tap(6, id, { t: 'write' });
    const e = await s.admin.find(s.feb._id);
    const created = (await s.organisations.findMany()).items.find(
      (o) => o.name === 'Lisbon Python',
    );
    expect(created?.kind).toBe('user_group');
    expect(e.coHostOrganisationIds).toEqual([created?._id]);
    expect(e.startTime).toBe('18:30');
  });

  it('a Yes tapped twice keeps the answers already given', async () => {
    const s = await buildIntake({
      extraction: {
        ...NULLS,
        event_date: 'February',
        start_time: '6:30',
        co_host: 'Lisbon Python',
      },
    });
    await s.bot.handle(msg(1, 'Lisbon Python, February, 6:30'));
    const [p] = await s.all();
    const id = p?._id ?? '';
    const yes = await s.cb(id, { t: 'yes', candidate: 0 });
    await s.bot.handle(tapData(2, yes));
    await s.tap(3, id, { t: 'answer', question: 0, option: 1 });
    await s.bot.handle(tapData(2, yes));
    expect(note((await s.all())[0]).questions?.[0]?.answer).toBe('06:30');
  });
});

describe('what the bot refuses', () => {
  it('a note with a bank detail: not stored, not read', async () => {
    const s = await buildIntake();
    await s.bot.handle(msg(1, `Pay the venue to ${IBAN}`));
    expect(await s.all()).toEqual([]);
    expect(s.extracted).toEqual([]);
    expect(s.api.sent[0]?.text).toContain('bank detail');
  });

  it('an edited message and a voice message are answered, not read', async () => {
    const s = await buildIntake();
    await s.bot.handle({ update_id: 1, edited_message: message(1, 'NORVELA fits 70') });
    await s.bot.handle({ update_id: 2, message: message(2, undefined, { voice: {} }) });
    expect(s.extracted).toEqual([]);
    expect(s.api.sent.map((m) => m.text)).toEqual([
      'Edited notes are not read: send it again as a new message.',
      'Text, a photo or a file only.',
    ]);
  });

  it('callback data that is not a known action is answered "Unknown note."', async () => {
    const s = await buildIntake();
    await s.bot.handle(tapData(1, 'f:not-an-id:0:1'));
    expect(s.api.answers).toEqual(['Unknown note.']);
  });
});

describe('no match: one event at a time, then a new one with a typed title', () => {
  it('No to the upcoming event, then New event: the title is asked, said to be published, and used', async () => {
    const s = await buildIntake({
      extraction: { ...NULLS, event_date: '12 May', capacity: 'for 40 people' },
    });
    await s.bot.handle(msg(1, 'Room at Cogwheel for 40 people on 12 May'));
    expect(s.api.sent[0]?.text).toContain('Is this note about Vector search in production');
    const [p] = await s.all();
    const id = p?._id ?? '';
    await s.tap(2, id, { t: 'no', candidate: 0 });
    expect(s.api.last()).toContain('Is this a new event?');
    await s.tap(3, id, { t: 'new' });
    expect(s.api.last()).toContain('It is published: it is the Luma event name');
    await s.bot.handle(msg(4, 'MongoDB in May'));
    expect(s.api.sent.at(-1)?.text).toContain('New event: "MongoDB in May"');
    expect(note((await s.all())[0]).newEventTitle).toBe('MongoDB in May');
    await s.tap(5, id, { t: 'toggle', field: 0, to: true });
    await s.tap(6, id, { t: 'toggle', field: 1, to: true });
    await s.tap(7, id, { t: 'write' });
    const created = (await s.admin.list()).find((e: Event) => e.title === 'MongoDB in May');
    expect(created?.phase).toBe('idea');
    expect(created?.capacity?.value).toBe(40);
    // A day with no time is local midnight, as `event import` stores it: 12 May in Lisbon is 11 May 23:00 UTC.
    expect(created?.date).toBe('2027-05-11T23:00:00.000Z');
  });

  it('a title another event has is not taken, and the next one sent is', async () => {
    const s = await buildIntake({ extraction: { ...NULLS, capacity: 'for 40 people' } });
    await s.bot.handle(msg(1, 'Room at Cogwheel for 40 people'));
    const id = (await s.all())[0]?._id ?? '';
    await s.tap(2, id, { t: 'new' });
    await s.bot.handle(msg(3, 'vector search in Production'));
    expect(s.api.sent.some((m) => m.text.includes('already exists'))).toBe(true);
    expect((await s.all())[0]?.state).toBe('awaiting_title');
    await s.bot.handle(msg(4, 'MongoDB in May'));
    expect(note((await s.all())[0]).newEventTitle).toBe('MongoDB in May');
    expect(await s.admin.list()).toHaveLength(1);
  });

  it('New event after a match was shown writes to the NEW event, not to the one shown first', async () => {
    const s = await buildIntake({
      extraction: { ...NULLS, capacity: 'fits 60 people', venue_name: 'NORVELA' },
    });
    await s.bot.handle(msg(1, 'NORVELA fits 60 people'));
    const [p] = await s.all();
    const id = p?._id ?? '';
    expect(p?.eventId).toBe(s.feb._id);
    await s.tap(2, id, { t: 'other' });
    await s.tap(3, id, { t: 'no', candidate: 0 });
    await s.tap(4, id, { t: 'new' });
    await s.bot.handle(msg(5, 'A brand new meetup'));
    const fields = note((await s.all())[0]).fields;
    const i = fields.findIndex((f) => f.key === 'capacity');
    await s.tap(6, id, { t: 'toggle', field: i, to: true });
    await s.tap(7, id, { t: 'write' });
    expect((await s.admin.find(s.feb._id)).capacity).toBeUndefined();
    const created = (await s.admin.list()).find((e) => e.title === 'A brand new meetup');
    expect(created?.capacity?.value).toBe(60);
  });
});

describe('catching up', () => {
  it('the cursor moves past each update, and a gap over 24 hours is reported', async () => {
    const s = await buildIntake();
    s.api.queue = [msg(5, '/events'), msg(6, '/help')];
    expect(await s.bot.pollOnce(1)).toBe(2);
    expect((await s.cursor.get())?.offset).toBe(7);
    expect(await s.bot.pollOnce(1)).toBe(0);

    const later = await buildIntake({ now: new Date(NOW.getTime() + 30 * 3_600_000) });
    await later.cursor.advance(0, NOW);
    await later.bot.startupCheck();
    expect(later.api.sent[0]?.text).toContain('more than 24 hours');
    const soon = await buildIntake({ now: new Date(NOW.getTime() + 2 * 3_600_000) });
    await soon.cursor.advance(0, NOW);
    await soon.bot.startupCheck();
    expect(soon.api.sent).toEqual([]);
  });

  it('logs never carry the text of a note', async () => {
    const s = await buildIntake({
      extraction: { ...NULLS, capacity: 'fits 60 people', venue_name: 'NORVELA' },
    });
    s.api.queue = [msg(1, 'NORVELA fits 60 people')];
    await s.bot.pollOnce(1);
    const [p] = await s.all();
    await s.tap(2, p?._id ?? '', { t: 'toggle', field: 0, to: true });
    await s.tap(3, p?._id ?? '', { t: 'write' });
    expect(s.logs.join('\n')).not.toMatch(/NORVELA|fits 60/);
  });
});

describe('M7: callback data', () => {
  it('every action round-trips, and the longest stays under the 64 bytes Telegram allows', () => {
    const id = 'abcdefabcdefabcdefabcdef';
    const actions = [
      { t: 'toggle', field: 13, to: true },
      { t: 'answer', question: 12, option: 3 },
      { t: 'yes', candidate: 11 },
      { t: 'no', candidate: 11 },
      { t: 'date', choice: 1 },
      { t: 'confirm', to: false },
      { t: 'other' },
      { t: 'new' },
      { t: 'write' },
      { t: 'cancel' },
    ] as const;
    for (const a of actions) {
      const data = encodeAction(id, a, 12345);
      expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
      expect(decodeAction(data)).toEqual({ id, action: a, version: 12345 });
    }
  });
});

describe('M7: the page and the phone are one queue', () => {
  const X = { ...NULLS, capacity: 'fits 60 people', venue_name: 'NORVELA' };

  it('a note written on the page appears on Telegram with its buttons, and is confirmed there', async () => {
    const s = await buildIntake({ extraction: X });
    const r = await s.intake.submitNote({
      text: 'NORVELA fits 60 people',
      surface: 'web',
      origin: { surface: 'web', clientId: 'page-note-0001' },
      receivedAt: NOW.toISOString(),
    });
    const id = r.proposal?._id ?? '';
    await s.intake.process(id);
    await s.bot.syncOnce(new Date(NOW.getTime() - 60_000).toISOString());
    expect(s.api.sent).toHaveLength(1);
    expect(s.api.sent[0]?.text).toContain('Note from the page');
    expect(s.api.sent[0]?.text).toContain('«NORVELA fits 60 people»');
    expect(s.api.sent[0]?.keyboard?.flat().some((b) => b.text === 'Cancel')).toBe(true);
    // Confirmed on the phone.
    await s.tap(1, id, { t: 'answer', question: 0, option: 1 });
    const i = note((await s.all())[0]).fields.findIndex((f) => f.key === 'capacity');
    await s.tap(2, id, { t: 'toggle', field: i, to: true });
    await s.tap(3, id, { t: 'write' });
    expect((await s.admin.find(s.feb._id)).capacity?.value).toBe(60);
    // The page sees it settled: nothing open.
    expect(await s.intake.open()).toEqual([]);
  });

  it('a note from Telegram confirmed on the page: the Telegram message loses its buttons and says where', async () => {
    const s = await buildIntake({ extraction: X });
    await s.bot.handle(msg(1, 'NORVELA fits 60 people'));
    const [p] = await s.all();
    const id = p?._id ?? '';
    const messageId = s.api.sent[0]?.id ?? 0;
    const stale = await s.cb(id, { t: 'answer', question: 0, option: 1 });
    await s.web(id, { t: 'answer', question: 0, option: 1 });
    const i = note((await s.all())[0]).fields.findIndex((f) => f.key === 'capacity');
    await s.web(id, { t: 'toggle', field: i, to: true });
    const w = await s.web(id, { t: 'write' });
    expect(w.proposal?.state).toBe('written');
    await s.bot.syncOnce(new Date(NOW.getTime() - 60_000).toISOString());
    const shown = s.api.shows(messageId);
    expect(shown?.text).toContain(
      'Written to Vector search in production (23 February) on the page',
    );
    expect(shown?.keyboard ?? []).toEqual([]);
    // A late tap on the phone's old button: refused, and nothing written twice.
    await s.bot.handle(tapData(9, stale));
    expect(s.api.answers.at(-1)).toBe('Already written on the page.');
    expect(s.applied).toHaveLength(1);
  });

  it('a tap on a message the page has moved on from is refused, and the message is redrawn as it is now', async () => {
    const s = await buildIntake({ extraction: X });
    await s.bot.handle(msg(1, 'NORVELA fits 60 people'));
    const [p] = await s.all();
    const id = p?._id ?? '';
    const old = await s.cb(id, { t: 'answer', question: 0, option: 0 });
    await s.web(id, { t: 'answer', question: 0, option: 1 });
    const editsBefore = s.api.edits.length;
    await s.bot.handle(tapData(2, old));
    expect(s.api.answers.at(-1)).toBe('This changed elsewhere: here it is as it is now.');
    expect(s.api.edits.length).toBe(editsBefore + 1);
    // The page's answer (No) stands: the venue was dropped, not created.
    expect(note((await s.all())[0]).fields.find((f) => f.key === 'venue')?.dropped).toBe(true);
  });

  it('Write pressed on both surfaces at once: one write, one organisation', async () => {
    const s = await buildIntake({ extraction: X });
    await s.bot.handle(msg(1, 'NORVELA fits 60 people'));
    const [p] = await s.all();
    const id = p?._id ?? '';
    await s.web(id, { t: 'answer', question: 0, option: 0 });
    await s.web(id, { t: 'answer', question: 1, option: 0 });
    const v = (await s.proposals.findById(id))?.version ?? 0;
    const [a, b] = await Promise.all([
      s.intake.act(id, { t: 'write' }, v, 'web'),
      s.intake.act(id, { t: 'write' }, v, 'telegram'),
    ]);
    expect(s.applied).toHaveLength(1);
    expect([a.refused, b.refused].filter(Boolean)).toHaveLength(1);
    expect((await s.proposals.findById(id))?.state).toBe('written');
    expect(
      (await s.organisations.findMany()).items.filter((o) => o.name === 'NORVELA'),
    ).toHaveLength(1);
  });
});

describe('M7: a receipt sent to the bot', () => {
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
  const ROW = {
    date: '2027-02-23',
    merchant: 'PIZZARIA LUZ LDA',
    description: 'pizzas',
    category: 'food_beverage' as const,
    categoryRule: 'pizza',
    currency: 'EUR',
    amountCents: 4560,
    reimbursable: true,
    lines: [],
    flags: [],
  };
  const READ = {
    read: 'ocr' as const,
    reading: {
      merchant: 'PIZZARIA LUZ LDA',
      date: '2027-02-23',
      total: '45,60',
      currency: 'EUR',
      lines: [],
    },
    row: ROW,
    flags: ['read by OCR from a photo: compare with the receipt'],
  };

  it('a photo is saved, read, matched by its date, confirmed and written with the receipt as its source; the hint is said once', async () => {
    const s = await buildIntake({ receipt: READ });
    s.api.files.set('photo-1', JPEG);
    s.api.files.set('photo-2', JPEG);
    await s.bot.handle({
      update_id: 1,
      message: message(1, undefined, {
        photo: [{ file_id: 'small' }, { file_id: 'photo-1' }],
      }),
    });
    expect(s.api.sent[0]?.text).toBe(PHOTO_HINT);
    expect(s.read).toHaveLength(1);
    const view = s.api.sent[1]?.text ?? '';
    expect(view).toContain('Event: Vector search in production (23 February)');
    expect(view).toContain("Matched by the receipt's date");
    expect(view).toContain('PIZZARIA LUZ LDA');
    const [p] = await s.all();
    const id = p?._id ?? '';
    await s.tap(2, id, { t: 'confirm', to: true });
    await s.tap(3, id, { t: 'write' });
    const e = await s.admin.find(s.feb._id);
    expect(e.expenses).toHaveLength(1);
    expect(e.expenses?.[0]?.receipt?.path).toMatch(
      new RegExp(`^private/events/${s.feb._id}/receipts/receipt-.+\\.jpg$`),
    );
    const last = s.events.ledger.entries.at(-1);
    expect(last?.changes.length).toBeGreaterThan(0);
    expect(
      last?.changes.every((c) => c.path.startsWith('expenses.0') && c.source.kind === 'receipt'),
    ).toBe(true);
    // A second photo: no hint again.
    await s.bot.handle({
      update_id: 4,
      message: message(4, undefined, { photo: [{ file_id: 'photo-2' }] }),
    });
    expect(s.api.sent.filter((m) => m.text === PHOTO_HINT)).toHaveLength(1);
  });

  it('a photo that reads back too few lines: said outright, asked again as a file; nothing proposed', async () => {
    const s = await buildIntake({
      receipt: {
        read: 'unread',
        flags: ['a photo that read back 1 line(s)'],
        shortPhoto: { lines: 1 },
        textRead: { lines: 1, chars: 10 },
      },
    });
    s.api.files.set('photo-1', JPEG);
    await s.bot.handle({
      update_id: 1,
      message: message(1, undefined, {
        photo: [
          { file_id: 'small', width: 90, height: 320 },
          { file_id: 'photo-1', width: 360, height: 1280 },
        ],
      }),
    });
    expect(s.readOpts).toEqual([{ sentAsPhoto: true }]);
    const said = s.api.last();
    expect(said).toContain('This was sent as a photo');
    expect(said).toContain('only 1 line(s)');
    expect(said).toContain('again as a file');
    const [p] = await s.all();
    expect(p?.state).toBe('cancelled');
    expect(p?.payload).toMatchObject({
      kind: 'receipt',
      sentAs: 'photo',
      photoSize: { width: 360, height: 1280 },
      textRead: { lines: 1, chars: 10 },
    });
    expect(s.logs).toContain(
      `receipt ${p?._id ?? ''}: sent as photo, 360x1280 px; read 1 line(s), 10 characters (unread)`,
    );
    expect(s.api.sent.at(-1)?.keyboard).toBeUndefined();
  });

  it('the photo rule counts lines that hold text: a store name alone is 1, under the minimum', () => {
    expect(photoLines('CONTINENTE\n\n  \n')).toBe(1);
    expect(photoLines('CONTINENTE')).toBeLessThan(MIN_PHOTO_LINES);
    expect(photoLines('A\nB\nC')).toBe(MIN_PHOTO_LINES);
  });

  it('a file is read as a file: the photo rule never applies to it', async () => {
    const s = await buildIntake({ receipt: READ });
    s.api.files.set('doc', JPEG);
    await s.bot.handle({
      update_id: 1,
      message: message(1, undefined, { document: { file_id: 'doc', file_name: 'r.jpg' } }),
    });
    expect(s.readOpts).toEqual([{ sentAsPhoto: false }]);
    expect(s.api.last()).toContain('PIZZARIA LUZ LDA');
  });

  it('a file is not hinted at; a printed date that reads two ways is asked, then the event', async () => {
    const { date: _d, ...undated } = ROW;
    const s = await buildIntake({
      receipt: {
        ...READ,
        reading: { ...READ.reading, date: '03/04/27' },
        row: undated,
        dateChoices: ['2027-04-03', '2027-03-04'],
      },
    });
    s.api.files.set('doc', Buffer.from('%PDF-1.4\n'));
    await s.bot.handle({
      update_id: 1,
      message: message(1, undefined, { document: { file_id: 'doc', file_name: 'Fatura.pdf' } }),
    });
    expect(s.api.sent.some((m) => m.text === PHOTO_HINT)).toBe(false);
    expect(s.api.last()).toContain('reads more than one way');
    const [p] = await s.all();
    await s.tap(2, p?._id ?? '', { t: 'date', choice: 0 });
    expect(s.api.last()).toContain('Is this receipt for Vector search in production');
  });
});
