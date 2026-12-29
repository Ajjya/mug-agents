import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  extractNote,
  findContactDetails,
  maskForIntake,
  noteIntakeSchema,
  type NoteIntake,
} from '../../src/events/speaker-intake.js';
import type { StructuredCall } from '../../src/llm/structured.js';
import {
  parseClock,
  parseCount,
  parseFood,
  parseMinutes,
  parseNoteDay,
} from '../../src/intake/note/note-values.js';

const WRITTEN = '2026-12-16';

describe('a span becomes a value in code, and nothing is guessed', () => {
  it('a date with the month named, with or without a year or a weekday', () => {
    expect(parseNoteDay('23 Feb', WRITTEN)).toEqual({ ok: true, value: '2027-02-23' });
    expect(parseNoteDay('Feb 23rd', WRITTEN)).toEqual({ ok: true, value: '2027-02-23' });
    expect(parseNoteDay('Tuesday 23 February', WRITTEN)).toEqual({ ok: true, value: '2027-02-23' });
    expect(parseNoteDay('23 February 2028', WRITTEN)).toEqual({ ok: true, value: '2028-02-23' });
    expect(parseNoteDay('2027-02-23', WRITTEN)).toEqual({ ok: true, value: '2027-02-23' });
  });

  it('a date without a year is the first one not more than a week before the note', () => {
    expect(parseNoteDay('12 Dec', WRITTEN)).toEqual({ ok: true, value: '2026-12-12' });
    expect(parseNoteDay('1 Dec', WRITTEN)).toEqual({ ok: true, value: '2027-12-01' });
  });

  it('a numeric date that reads one way is taken; one that reads two ways offers both, day first', () => {
    expect(parseNoteDay('23/02', WRITTEN)).toEqual({ ok: true, value: '2027-02-23' });
    expect(parseNoteDay('03.04.2027', WRITTEN)).toMatchObject({
      ok: false,
      alternatives: ['2027-04-03', '2027-03-04'],
    });
  });

  it('a month alone is not a date, but says which month', () => {
    expect(parseNoteDay('February', WRITTEN)).toMatchObject({ ok: false, month: 2 });
    expect(parseNoteDay('in February', WRITTEN)).toMatchObject({ ok: false });
  });

  it('refuses a wrong weekday and a non-date', () => {
    const wrong = parseNoteDay('Monday 23 February', WRITTEN);
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.why).toContain('Tuesday');
    expect(parseNoteDay('next week', WRITTEN).ok).toBe(false);
    expect(parseNoteDay('30 Feb', WRITTEN).ok).toBe(false);
  });

  it('a time: 24-hour or with am/pm; a bare hour from 1 to 11 offers both readings, evening first', () => {
    expect(parseClock('18:30')).toEqual({ ok: true, value: '18:30' });
    expect(parseClock('18h30')).toEqual({ ok: true, value: '18:30' });
    expect(parseClock('6.30pm')).toEqual({ ok: true, value: '18:30' });
    expect(parseClock('6pm')).toEqual({ ok: true, value: '18:00' });
    expect(parseClock('09:00')).toEqual({ ok: true, value: '09:00' });
    expect(parseClock('12am')).toEqual({ ok: true, value: '00:00' });
    expect(parseClock('6:30')).toMatchObject({ ok: false, alternatives: ['18:30', '06:30'] });
    expect(parseClock('25:00').ok).toBe(false);
  });

  it('counts, minutes and food', () => {
    expect(parseCount('50 people')).toEqual({ ok: true, value: 50 });
    expect(parseCount('40-50 people').ok).toBe(false);
    expect(parseMinutes('30 min')).toEqual({ ok: true, value: 30 });
    expect(parseMinutes('1.5 hours')).toEqual({ ok: true, value: 90 });
    expect(parseMinutes('soon').ok).toBe(false);
    expect(parseFood('pizza and drinks on them')).toEqual({ ok: true, value: true });
    expect(parseFood('no food this time')).toEqual({ ok: true, value: false });
  });
});

describe('masking keeps privacy AND the field', () => {
  const NOTE =
    'NORVELA confirmed 23 Feb 2027-02-23, room for 50. Ana Ruiz is the contact: ana.ruiz@norvela.invalid, +351 912 345 678.';

  it('emails and phone numbers are found in code, as written, before any model', () => {
    expect(findContactDetails(NOTE).map((d) => [d.kind, d.span])).toEqual([
      ['email', 'ana.ruiz@norvela.invalid'],
      ['phone', '+351 912 345 678'],
    ]);
  });

  it('a date is never masked as a phone number', () => {
    const masked = maskForIntake(NOTE);
    expect(masked).toContain('2027-02-23');
    expect(masked).toContain('23 Feb');
    expect(masked).toContain('[email]');
    expect(masked).toContain('[phone]');
    expect(masked).not.toContain('ana.ruiz@norvela.invalid');
    expect(masked).not.toContain('912 345 678');
    expect(findContactDetails('on 23/02/2027 at 18:30').length).toBe(0);
  });

  it('the model is sent the masked note, never the details', async () => {
    let prompt = '';
    const stub: StructuredCall = <T>(schema: z.ZodType<T>, p: string) => {
      prompt = p;
      return Promise.resolve({
        value: schema.parse(NULLS),
        calls: [],
        model: { provider: 'ollama', model: 'stub' } as never,
      });
    };
    await extractNote(stub, NOTE);
    expect(prompt).toContain('NORVELA confirmed 23 Feb');
    expect(prompt).not.toContain('ana.ruiz@norvela.invalid');
    expect(prompt).not.toContain('912 345 678');
  });

  it('a value must be a span of the note; a placeholder is never a value', () => {
    const masked = maskForIntake(NOTE);
    const ok = noteIntakeSchema(masked).safeParse({ ...NULLS, capacity: 'room for 50' });
    expect(ok.success).toBe(true);
    const invented = noteIntakeSchema(masked).safeParse({ ...NULLS, capacity: '50 people' });
    expect(invented.success).toBe(false);
    const placeholder = noteIntakeSchema(masked).safeParse({
      ...NULLS,
      venue_contact_name: '[email]',
    });
    expect(placeholder.success).toBe(false);
  });
});

const NULLS: NoteIntake = {
  event_date: null,
  start_time: null,
  end_time: null,
  city: null,
  venue_name: null,
  venue_address: null,
  venue_contact_name: null,
  online: null,
  capacity: null,
  co_host: null,
  food: null,
  speaker_name: null,
  speaker_confirmed: null,
  talk_duration: null,
  talk_language: null,
};
