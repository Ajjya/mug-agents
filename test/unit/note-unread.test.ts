import { describe, expect, it } from 'vitest';
import { unreadRuns } from '../../src/intake/note/unread.js';

describe('unread words: two or more in a row are content', () => {
  it.each([
    ['talk 1 is running vector search, by ana two', ['ana two'], ['running vector search']],
    ['ana two. slides next week', ['ana two'], ['slides next week']],
    ['ana two, all agreed', ['ana two'], []],
    ['ana two. thanks a lot, see you there', ['ana two'], []],
    ['Event will start at 18:30', ['18:30'], []],
    // What was read ends a run; so does a sentence; wrapping does not.
    ['bring 18:30 cables', ['18:30'], []],
    ['bring. cables', [], []],
    ['bring\ncables', [], ['bring cables']],
    ['bring\n\ncables', [], []],
    // Spans that overlap both count, and a span is whole words.
    ['room for 50 people, pizza', ['room for 50 people', '50 people, pizza'], []],
    ['showing slides', ['show'], ['showing slides']],
  ])('%s', (note, read, want) => {
    expect(unreadRuns(note, read)).toEqual(want);
  });
});
