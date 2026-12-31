import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkWhole, givenOf, type WholeCase } from '../../evals/notes/whole.js';
import { NoteIntakeSchema, noteIntakeSchema } from '../../src/events/speaker-intake.js';

const cases = JSON.parse(readFileSync('evals/notes/whole.json', 'utf8')) as WholeCase[];

describe('evals/notes: a whole note gives exactly what it says, and nothing else', () => {
  it.each(cases.map((c) => [`${c.missed ? 'missed: ' : ''}${c.note}`, c] as const))(
    '%s',
    (_n, c) => {
      // What a case hands over must be what the model would be allowed to.
      expect(noteIntakeSchema(c.note).safeParse(givenOf(c)).success).toBe(true);
      expect(checkWhole(c, givenOf(c)).wrong).toEqual([]);
    },
  );
  it('every field a note can fill has a case: a new one without any fails here', () => {
    const covered = new Set(cases.flatMap((c) => Object.keys(c.given)));
    expect(Object.keys(NoteIntakeSchema.shape).filter((k) => !covered.has(k))).toEqual([]);
  });
  it('one field missing or one too many fails a case', () => {
    const [c] = cases;
    if (!c) throw new Error('no cases');
    expect(checkWhole(c, { ...givenOf(c), talk_title: null }).wrong).not.toEqual([]);
    expect(checkWhole({ ...c, reads: c.reads.slice(1) }, givenOf(c)).wrong).toHaveLength(1);
  });
  it.each([
    ['talk 1, speaker Ana Two', 'talk 1'],
    ['Ana Two sent her abstract, it is about vector indexes', 'vector indexes'],
  ])('what a model has called a title and is none, in "%s"', (note, talk_title) => {
    const c = { why: '', note, given: { speaker_name: 'Ana Two', talk_title }, reads: [] };
    expect(checkWhole(c, givenOf(c)).wrong.join()).not.toContain('talkTitle');
  });
  it('one field lost from any note, of two words or more, is said back, in capitals or not', () => {
    const lost = cases
      .filter((c) => !c.missed && !c.stored)
      .flatMap((c) =>
        (['talk_title', 'speaker_affiliation', 'venue_address', 'food'] as const).flatMap((k) =>
          (c.given[k] ?? '').split(' ').length > 1 ? [{ c, k, gone: c.given[k] ?? '' }] : [],
        ),
      );
    expect(lost.length).toBeGreaterThan(20);
    const silent = lost.flatMap(({ c, k, gone }) =>
      [(s: string) => s, (s: string) => s.toLowerCase()].flatMap((as) => {
        const given = Object.fromEntries(
          Object.entries({ ...givenOf(c), [k]: null }).map(([f, v]) => [
            f,
            typeof v === 'string' ? as(v) : v,
          ]),
        );
        const bare = { why: '', note: as(c.note), given, reads: [] };
        // Whatever comes of it: words said back, or a question that shows them.
        const said = checkWhole(bare, givenOf(bare)).wrong.join('\n').toLowerCase();
        const word = gone
          .toLowerCase()
          .split(/[^\p{L}]+/u)
          .filter((w) => w.length > 2);
        return word.some((w) => said.includes(w)) ? [] : [`${as(c.note)} (${k})`];
      }),
    );
    expect(silent).toEqual([]);
  });
});
