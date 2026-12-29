import { describe, expect, it } from 'vitest';
import { endOfLocalDay, resolveDue } from '../../src/tasks/due.js';

const TZ = 'Europe/Lisbon';
// Wednesday 4 November 2026, 10:00 in Lisbon (WET, UTC+0).
const MSG = '2026-11-04T10:00:00.000Z';
const on = (y: number, m: number, d: number) => endOfLocalDay({ y, m, d }, TZ);
const msgDue = (expression: string, messageDate = MSG) =>
  resolveDue(expression, { messageDate, timeZone: TZ });

describe('due dates: resolved in code against the message date', () => {
  it.each([
    ['by Friday', on(2026, 11, 6)],
    ['by Fri.', on(2026, 11, 6)],
    ['this Friday', on(2026, 11, 6)],
    ['by Friday at 5pm', on(2026, 11, 6)],
    ['by Wednesday', on(2026, 11, 4)], // the message's own weekday is that day, not next week
    ['by Monday', on(2026, 11, 9)],
    ['today', on(2026, 11, 4)],
    ['by end of day', on(2026, 11, 4)],
    ['by tomorrow', on(2026, 11, 5)],
    ['by the end of this week', on(2026, 11, 6)],
    ['by the end of the month', on(2026, 11, 30)],
    ['by 12 December', on(2026, 12, 12)],
    ['by December 12th', on(2026, 12, 12)],
    ['before the 12th of Dec', on(2026, 12, 12)],
    ['by Saturday, 12 December', on(2026, 12, 12)],
    ['by 5 January', on(2027, 1, 5)], // earlier in the year than the message: next year
    ['by 2 November', on(2026, 11, 2)], // two days overdue is still this year's
    ['by 12 December 2026', on(2026, 12, 12)],
    ['2026-12-12', on(2026, 12, 12)],
  ])('"%s"', (expression, dueAt) => {
    expect(msgDue(expression)).toEqual({ resolved: true, dueAt, from: 'message' });
  });

  it('end of day is the end of the LOCAL day (summer time: 22:59:59.999Z in Lisbon)', () => {
    expect(msgDue('today', '2026-07-01T10:00:00.000Z')).toEqual({
      resolved: true,
      dueAt: '2026-07-01T22:59:59.999Z',
      from: 'message',
    });
  });

  it.each([
    'next Friday', // this week's or the following week's: not certain
    'soon',
    'asap',
    'by mid-December',
    'by 12/11', // day/month or month/day
    'by Friday, 13 December', // 13 December 2026 is a Sunday: the words contradict each other
    'within 3 business days',
    'by 31 February',
  ])('"%s" is not understood: no date, never a guess', (expression) => {
    expect(msgDue(expression)).toEqual({ resolved: false, reason: 'not understood' });
  });

  it('"end of this week" written on a weekend is not certain', () => {
    expect(msgDue('by the end of this week', '2026-11-07T10:00:00.000Z')).toEqual({
      resolved: false,
      reason: 'not understood',
    });
  });
});

describe('due dates: resolved against the LINKED event, and only a linked one', () => {
  const EVENT = '2026-11-25T18:30:00.000Z';
  const evDue = (expression: string, eventDate?: string) =>
    resolveDue(expression, {
      messageDate: MSG,
      timeZone: TZ,
      ...(eventDate ? { eventDate } : {}),
    });

  it.each([
    ['within 7 days of the event', on(2026, 12, 2)],
    ['within 7 days after the MUG', on(2026, 12, 2)],
    ['before the event', on(2026, 11, 24)],
    ['at least 3 days before the meetup', on(2026, 11, 22)],
    ['by the day of the event', on(2026, 11, 25)],
  ])('"%s"', (expression, dueAt) => {
    expect(evDue(expression, EVENT)).toEqual({ resolved: true, dueAt, from: 'event' });
  });

  it('with no linked event it is unresolved, and says why', () => {
    expect(evDue('within 7 days of the event')).toEqual({
      resolved: false,
      reason: 'no linked event',
    });
    expect(evDue('before the event')).toEqual({ resolved: false, reason: 'no linked event' });
  });
});
