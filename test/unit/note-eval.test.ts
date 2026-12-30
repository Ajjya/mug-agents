import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { expected, type NoteCase, outcome, wordsOf } from '../../evals/notes/eval.js';

/** The eval set of typed formats (evals/notes/cases.json), its code half, on every run of the tests. */
const cases = JSON.parse(readFileSync('evals/notes/cases.json', 'utf8')) as NoteCase[];

describe('evals/notes: every format reads, asks or is refused as expected', () => {
  it.each(cases.map((c) => [`${c.field}: ${c.note ?? c.typed}`, c] as const))('%s', (_n, c) => {
    expect(outcome(c, wordsOf(c))).toBe(expected(c));
  });
  it('a short and a long weekday name are the same thing', () => {
    const of = (typed: string): string | undefined => {
      const c = cases.find((x) => x.field === 'event_date' && x.typed === typed);
      return c && expected(c);
    };
    for (const [short, long] of [
      ['Tue', 'Tuesday'],
      ['this Tue', 'this Tuesday'],
      ['next Tue', 'next Tuesday'],
      ['Tue 23', 'Tuesday 23'],
      ['Tue, 23.02', 'Tuesday, 23.02'],
    ] as const) {
      expect(of(short)).toBeDefined();
      expect(of(short)).toBe(of(long));
    }
  });
});
