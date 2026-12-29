import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { LinkedMail } from '../../src/events/event-mail.js';
import { parseTime, suggestFromMail, type SuggestOutput } from '../../src/events/suggest.js';
import type { StructuredCall } from '../../src/llm/structured.js';

const MAIL: LinkedMail[] = [
  {
    id: 'm0',
    subject: 'Re: joint meetup',
    receivedAt: '2026-10-14T09:57:50.000Z',
    text: 'The room has seats for 50 people.\nDoors open at 18h00 for the organisers.\n[address]',
  },
];

const stub =
  (answer: SuggestOutput): StructuredCall =>
  <T>(schema: z.ZodType<T>) =>
    Promise.resolve({ value: schema.parse(answer), calls: [], model: {} as never });

describe('suggest: values from linked mail, each checked in code', () => {
  it('drops a suggestion that is not verbatim, and keeps the others', async () => {
    const r = await suggestFromMail(
      stub({
        suggestions: [
          {
            field: 'capacity',
            value: '50 people',
            message: 0,
            sentence: 'The room has seats for 50 people.',
          },
          // the value is not in its sentence: a fabrication
          {
            field: 'venue_name',
            value: 'NORVELA',
            message: 0,
            sentence: 'The room has seats for 50 people.',
          },
          // masked text is not a value
          { field: 'venue_address', value: '[address]', message: 0, sentence: '[address]' },
        ],
      }),
      MAIL,
      {},
    );
    expect(r.proposals.map((p) => [p.field, p.value])).toEqual([['capacity', 50]]);
    expect(r.refused.map((x) => x.field)).toEqual(['venue_name', 'venue_address']);
  });

  it('a value the record already holds differently is a disagreement, never a proposal', async () => {
    const r = await suggestFromMail(
      stub({
        suggestions: [
          {
            field: 'capacity',
            value: '50 people',
            message: 0,
            sentence: 'The room has seats for 50 people.',
          },
          {
            field: 'arrival_time',
            value: '18h00',
            message: 0,
            sentence: 'Doors open at 18h00 for the organisers.',
          },
        ],
      }),
      MAIL,
      { capacity: 60 },
    );
    expect(r.disagreements.map((d) => [d.field, d.recorded, d.value])).toEqual([
      ['capacity', '60', 50],
    ]);
    expect(r.proposals.map((p) => [p.field, p.value])).toEqual([['arrival_time', '18:00']]);
  });

  it('no linked mail: no model call', async () => {
    const never: StructuredCall = () => Promise.reject(new Error('called'));
    const r = await suggestFromMail(never, [], {});
    expect(r.proposals).toEqual([]);
  });

  it('reads times in code, and a vague time is not one', () => {
    expect(parseTime('18h30')).toBe('18:30');
    expect(parseTime('6:30 pm')).toBe('18:30');
    expect(parseTime('18:00')).toBe('18:00');
    expect(parseTime('30 minutes before the event time')).toBeUndefined();
  });
});
