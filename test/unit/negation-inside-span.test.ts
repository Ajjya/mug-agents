import { describe, expect, it } from 'vitest';
import { negationCue } from '../../src/intake/note/guards.js';
import { PARSER_READS } from '../../src/intake/note/note-values.js';

/**
 * 17 Dec: a cue INSIDE the span was ignored ("the value's own wording"), and only food's parser reads negation, so a
 * cue it does not read ("only") was looked at by nothing. Now a cue inside the span holds the value unless the field's
 * own parser reads that word.
 */

const FEB =
  'We can offer a selection of sandwiches, including cheese, egg, and tomato options, along with hot tea only.';
const FEB_SPAN =
  'selection of sandwiches, including cheese, egg, and tomato options, along with hot tea only';

describe('negationCue, inside the span', () => {
  it("February's food sentence, as the model spanned it, is held on 'only'", () => {
    expect(negationCue(FEB, FEB_SPAN, PARSER_READS.foodProvided)).toBe('only');
  });

  it('a short span in the first clause is still not held: the clause rule is unchanged', () => {
    expect(
      negationCue(FEB, 'a selection of sandwiches', PARSER_READS.foodProvided),
    ).toBeUndefined();
  });

  it("a word the field's parser reads is the value, not a hold: food 'not' -> false, asked nothing", () => {
    expect(
      negationCue('They are not providing food.', 'not providing food', PARSER_READS.foodProvided),
    ).toBeUndefined();
  });

  it('the same word in a field whose parser does not read it holds the value', () => {
    expect(negationCue('Capacity is not 50 people.', 'not 50 people', PARSER_READS.capacity)).toBe(
      'not',
    );
    expect(negationCue("We won't fit 60 people.", "won't fit 60 people")).toBe("won't");
  });

  it('a cue food reads but that is also a cue word elsewhere is still held outside the span', () => {
    expect(
      negationCue('Pizza is not included, only drinks.', 'drinks', PARSER_READS.foodProvided),
    ).toBe('only');
  });

  it('the 16 Dec cases still hold from outside the span', () => {
    expect(negationCue('Lisbon JUG is not co-hosting February any more', 'Lisbon JUG')).toBe('not');
    expect(
      negationCue('Lisbon JUG is NOT co-hosting the February meetup, only python UG', 'python UG'),
    ).toBe('only');
  });
});
