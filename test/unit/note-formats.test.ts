import { describe, expect, it } from 'vitest';
import { printedToCents, typedToCents } from '../../src/events/expense-rules.js';
import {
  parseCount,
  parseMinutes,
  parseNoteDay,
  type Parsed,
} from '../../src/intake/note/note-values.js';
import { buildIntake, msg, NULLS } from '../support/intake-harness.js';

/** 30 Dec: dates, capacities, lengths and money, read the way they are typed; what is open is asked. */

const WRITTEN = '2026-12-30'; // a Wednesday
const say = <T>(p: Parsed<T>): string =>
  p.ok ? String(p.value) : p.alternatives ? `ask: ${p.alternatives.join(' | ')}` : 'refused';

describe('dates', () => {
  it.each([
    '23Feb',
    '23feb2027',
    'Feb23',
    '23 Feb 27',
    "23 Feb '27",
    '23 fev',
    '23 de fevereiro',
    'terça-feira, 23 de fevereiro',
    '2027/02/23',
    '20270223',
    'Tue, 23.02',
    '23 Febuary',
    'Teusday 23 Feb',
    '23 Feb at 18:00',
  ])('%s', (s) => {
    expect(say(parseNoteDay(s, WRITTEN))).toBe('2027-02-23');
  });
  it.each([
    ['tomorrow', '2026-12-31'],
    ['amanhã', '2026-12-31'],
    ['this Tuesday', '2027-01-05'],
    ['next Tuesday', 'ask: 2027-01-05 | 2027-01-12'],
    ['Tuesday', 'ask: 2027-01-05 | 2027-01-12'],
    ['the 23rd', 'ask: 2027-01-23 | 2027-02-23'],
    ['Tue 23', 'ask: 2027-02-23 | 2027-03-23'],
    ['the 31st', 'ask: 2026-12-31 | 2027-01-31'],
    ['Sat 03/04', '2027-04-03'], // the weekday chooses the reading
    ['23', 'refused'],
    ['Monday 23.02', 'refused'],
    ['23 Feb 18', 'refused'],
    ['20271345', 'refused'],
    ['in two weeks', '2027-01-13'],
    ['in 3 days', '2027-01-02'],
    ["in two weeks' time", '2027-01-13'],
    ['a week from today', '2027-01-06'],
    ['soon', 'refused'],
  ])('%s -> %s', (s, out) => {
    expect(say(parseNoteDay(s, WRITTEN))).toBe(out);
  });
  it("the event's own day comes first when it is one of those, but not for a next one", () => {
    expect(say(parseNoteDay('the 23rd', WRITTEN, '2027-03-23'))).toContain('ask: 2027-03-23');
    expect(say(parseNoteDay('next Tuesday', WRITTEN, '2027-03-23'))).not.toContain('2027-03-23');
  });
});

describe('capacity, length and money', () => {
  it.each([
    ['1,000', '1000'],
    ['1.000 people', '1000'],
    ['fifty', '50'],
    ['a hundred and twenty', '120'],
    ['twenty-five people', '25'],
    ['50 people in one room', '50'],
    ['40-50', 'ask: 50 | 40'],
    ['between 40 and 50', 'ask: 50 | 40'],
    ['50/60', 'ask: 60 | 50'],
    ['2 rooms of 30', 'refused'],
  ])('capacity %s -> %s', (s, out) => {
    expect(say(parseCount(s))).toBe(out);
  });
  it.each([
    ['1h30', '90'],
    ['1:30', '90'],
    ['1 hour and 30 minutes', '90'],
    ['an hour and a half', '90'],
    ['half an hour', '30'],
    ['an hour', '60'],
    ['45 min.', '45'],
    ['45-minute talk', '45'],
    ['about 30 min', '30'],
    ["30'", '30'],
    ['forty minutes', '40'],
    ['30-45 min', 'ask: 30 | 45'],
    ['20+10 min', 'ask: 20 | 30'],
    ['20 min + 10 min questions', 'ask: 20 | 30'],
    ['0 min', 'refused'],
    ['long', 'refused'],
  ])('length %s -> %s', (s, out) => {
    expect(say(parseMinutes(s))).toBe(out);
  });
  it('typed money is generous; a printed total stays strict', () => {
    for (const s of ['12', '12€', '€12', '12 EUR', '12 euros', '12.00'])
      expect(typedToCents(s)).toBe(1200);
    expect(typedToCents('12,5')).toBe(1250);
    expect(typedToCents('12€30')).toBe(1230);
    expect(typedToCents('1,234.56')).toBe(123456);
    for (const s of ['1,234', '1.234', '~12', '12 30', 'abc'])
      expect(typedToCents(s)).toBeUndefined();
    expect(printedToCents('12')).toBeUndefined();
  });
});

describe('through the bot', () => {
  const propose = async (note: string, x: Partial<typeof NULLS>) => {
    const s = await buildIntake({ extraction: { ...NULLS, ...x } });
    await s.bot.handle(msg(1, note));
    const asked = (await s.all())[0];
    if (asked) await s.tap(2, asked._id, { t: 'yes', candidate: 0 });
    const payload = async () => {
      const p = (await s.all())[0];
      if (p?.payload.kind !== 'note') throw new Error('no note');
      return { id: p._id, n: p.payload };
    };
    return { s, payload };
  };
  it('a range of people is asked, and the answer is what is written down', async () => {
    const { s, payload } = await propose('February meetup, 140-150 people', {
      event_date: 'February',
      capacity: '140-150 people',
    });
    const { id, n } = await payload();
    expect(n.questions?.map((q) => q.options.map((o) => o.label))).toEqual([['Yes, 150', '140']]);
    await s.tap(3, id, { t: 'answer', question: 0, option: 1 });
    expect((await payload()).n.fields.map((f) => [f.display, f.value, f.confirmed])).toEqual([
      ['capacity: 140', '140', true],
    ]);
  });

  it('a capacity no meetup has is asked about; No leaves it out and says so', async () => {
    const { s, payload } = await propose('February meetup, room for 1,000', {
      event_date: 'February',
      capacity: '1,000',
    });
    const { id, n } = await payload();
    expect(n.questions?.[0]?.prompt).toContain('far more than a meetup usually holds');
    expect(n.questions?.[0]?.options.map((o) => o.label)).toEqual([
      'Yes, 1000',
      'No, leave it out',
    ]);
    await s.tap(3, id, { t: 'write' });
    expect((await s.all())[0]?.state).toBe('pending'); // not written while it is open
    await s.tap(4, id, { t: 'answer', question: 0, option: 1 });
    const after = (await payload()).n;
    expect(after.fields[0]).toMatchObject({ dropped: true, confirmed: false });
    expect(after.notes.join()).toContain('"1,000" not taken as the capacity');
  });

  it('20+10 asks for the talk alone or with its questions', async () => {
    const { payload } = await propose('February meetup: Ana Two, 20+10 min', {
      event_date: 'February',
      speaker_name: 'Ana Two',
      talk_duration: '20+10 min',
    });
    const q = (await payload()).n.questions?.find((x) => x.kind === 'choice');
    expect(q?.options.map((o) => o.label)).toEqual([
      'Yes, 20 minutes, the talk alone',
      '30 minutes, with 10 for questions',
    ]);
  });

  it('"tomorrow" is the day after the note was SENT, however late the bot reads it', async () => {
    const s = await buildIntake({ extraction: { ...NULLS, event_date: 'tomorrow' } });
    s.clock.now = new Date('2026-12-31T07:00:00Z');
    const m = msg(1, 'Meetup tomorrow');
    if (!m.message) throw new Error('no message');
    m.message.date = Date.parse('2026-12-30T23:30:00Z') / 1000;
    await s.bot.handle(m);
    const asked = (await s.all())[0];
    if (!asked) throw new Error('nothing proposed');
    await s.tap(2, asked._id, { t: 'yes', candidate: 0 });
    const p = (await s.all())[0]?.payload;
    expect(p?.kind === 'note' ? p.fields.map((f) => f.value) : []).toEqual(['2026-12-31']);
  });
});
