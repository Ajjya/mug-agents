import { describe, expect, it } from 'vitest';
import { readingText, readTime } from '../../src/intake/note/clock.js';
import { buildIntake, msg, NULLS } from '../support/intake-harness.js';

/** 30 Dec: a time is read the way it is typed, by the words around it; an open one is asked. */

const read = (note: string, span: string, role: 'start' | 'end' = 'start'): string => {
  const r = readTime(span, note, role);
  if ('why' in r) return `refused: ${r.why}`;
  return r.ok ? readingText(r.reading) : `ask: ${r.readings.map(readingText).join(' | ')}`;
};

describe('one time', () => {
  it.each([
    '18:00',
    '18-00',
    '18.00',
    '18h',
    '18h00',
    '1800',
    '18',
    '6pm',
    '6 pm',
    '18:00h',
    '18h00m',
    '6 p.m.',
    '6.00pm',
    '18 h',
  ])('start at %s', (t) => {
    expect(read(`Event will start at ${t}`, t)).toBe('18:00');
    expect(read(`Event will start at ${t}.`, `at ${t}`)).toBe('18:00');
    expect(read(`starts ${t} on 23 Feb, room for 50`, t)).toBe('18:00');
    expect(read(`from ${t}`, t)).toBe('18:00');
    expect(read(`until ${t}`, t, 'end')).toBe('18:00');
  });
  it('the rest of the hours', () => {
    expect(read('at 09:00', '09:00')).toBe('09:00');
    expect(read('at 12am', '12am')).toBe('00:00');
    expect(read('at noon', 'noon')).toBe('12:00');
    expect(read('start at 18-30', '18-30')).toBe('18:30');
    expect(read('around 18:15', 'around 18:15')).toBe('18:15');
  });
  it('in words', () => {
    expect(read('at half past six', 'half past six')).toBe('ask: 18:30 | 06:30');
    expect(read('at quarter to 7', 'quarter to 7')).toBe('ask: 18:45 | 06:45');
    expect(read("at six o'clock", "six o'clock")).toBe('ask: 18:00 | 06:00');
  });
  it('an hour that does not say which half of the day is asked, evening first', () => {
    expect(read('at 6:30', '6:30')).toBe('ask: 18:30 | 06:30');
    expect(read('at 6-30', '6-30')).toBe('ask: 18:30 | 06:30');
    expect(read('starts at 7', '7')).toBe('ask: 19:00 | 07:00');
  });
  it('a number is a time only when the sentence says so', () => {
    expect(read('NORVELA, 18', '18')).toContain('nothing beside it says it is a time');
    expect(read('at NORVELA 1800', '1800')).toContain('refused');
    expect(read('we start with 18 people', '18')).toContain('refused');
    expect(read('starting 2027', '2027')).toContain('refused');
    expect(read('at 25:00', '25:00')).toBe('refused: "25:00" is not a time of day');
    expect(read('room for 18, starts at 18', '18')).toBe('18:00');
  });
});

describe('a hyphen between two numbers', () => {
  it.each([
    ['NORVELA, 23 Feb, 18-20', '18-20', '18:00 to 20:00'],
    ['Event 18-20 at NORVELA', '18', '18:00 to 20:00'],
    ['from 18-20', '18-20', '18:00 to 20:00'],
    ['18:00-20:30', '18:00', '18:00 to 20:30'],
    ['from 18 to 20', '18', '18:00 to 20:00'],
    ['between 18 and 20', '18', '18:00 to 20:00'],
    ['6-8pm', '6-8pm', '18:00 to 20:00'],
    ['11-1pm', '11-1pm', '11:00 to 13:00'],
    ['18h-20h', '18h-20h', '18:00 to 20:00'],
    ['start at 18-20', '18-20', '18:20'],
    ['starts 18-20', '18-20', '18:20'],
    ['until 20-22', '20-22', '20:22'],
    ['Event 18-00', '18-00', '18:00'],
    ['6-8', '6-8', 'ask: 18:00 to 20:00 | 06:00 to 08:00'],
    ['It starts on Tuesday, 18-20', '18-20', 'ask: 18:00 to 20:00 | 18:20'],
    ['start at 18 - 20', '18 - 20', 'ask: 18:00 to 20:00 | 18:20'],
  ])('%s', (note, span, expected) => {
    expect(read(note, span)).toBe(expected);
  });
  it('a date or a head count is not a time', () => {
    expect(read('2027-02-23', '02')).toContain('refused');
    expect(read('18-20 people', '18-20')).toContain('refused');
  });
});

describe('through the bot', () => {
  const propose = async (note: string, x: Partial<typeof NULLS>) => {
    const s = await buildIntake({ extraction: { ...NULLS, ...x } });
    await s.bot.handle(msg(1, note));
    const asked = (await s.all())[0];
    if (asked) await s.tap(2, asked._id, { t: 'yes', candidate: 0 });
    const p = (await s.all())[0];
    if (p?.payload.kind !== 'note') throw new Error('no note');
    return { s, p, n: p.payload };
  };
  const live = (n: { fields: { key: string; value: string }[] }) =>
    n.fields.map((f) => `${f.key} ${f.value}`);

  it('"Event will start at 18-00" is 18:00', async () => {
    const { n } = await propose('February meetup. Event will start at 18-00', {
      event_date: 'February',
      start_time: '18-00',
    });
    expect(live(n)).toEqual(['startTime 18:00']);
  });
  it('a range is a start and an end, however the model cut it', async () => {
    for (const x of [
      { start_time: '18-20' },
      { start_time: '18-20', end_time: '18-20' },
      { start_time: '18', end_time: '20' },
      { end_time: '18-20' },
    ]) {
      const { n } = await propose('February meetup 18-20', { event_date: 'February', ...x });
      expect(live(n)).toEqual(['startTime 18:00', 'endTime 20:00']);
    }
  });
  it('"start at 18-20" is one time, even when the model took 20 for the end', async () => {
    const { n } = await propose('February meetup. Start at 18-20', {
      event_date: 'February',
      start_time: '18',
      end_time: '20',
    });
    expect(live(n)).toEqual(['startTime 18:20']);
  });
  it('an open one is asked, and the range answer confirms both ends', async () => {
    const note = 'February meetup starts on Tuesday, 18-20';
    const { s, p, n } = await propose(note, { event_date: 'February', start_time: '18-20' });
    expect(n.questions?.map((q) => q.options.map((o) => o.label))).toEqual([
      ['Yes, 18:00 to 20:00', '18:20'],
    ]);
    await s.tap(3, p._id, { t: 'answer', question: 0, option: 0 });
    const after = (await s.all())[0]?.payload;
    if (after?.kind !== 'note') throw new Error('no note');
    expect(after.fields.map((f) => [f.display, f.confirmed])).toEqual([
      ['start time: 18:00', true],
      ['end time: 20:00', true],
    ]);
  });
  it('something found and not taken is not "nothing in this note"', async () => {
    const { s, p } = await propose('February meetup. Start at 25-00', {
      event_date: 'February',
      start_time: '25-00',
    });
    const { text } = await s.intake.view(p);
    expect(text).toContain('I found something in this note but could not use it');
    expect(text).toContain('Start time not taken: "25-00" is not a time of day.');
    expect(text).not.toContain('Nothing in this note');
  });
});
