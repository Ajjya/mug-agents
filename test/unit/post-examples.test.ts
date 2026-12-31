import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { postExamples, POSTS_DIR } from '../../src/events/post-examples.js';

/** The organiser's own posts, read from private/posts/ at every call. */

let root: string;
const put = (path: string, text: string): void => {
  const to = join(root, POSTS_DIR, path);
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, text);
};
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'posts-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('post examples', () => {
  it('no folders: every list is empty, and nothing is made', () => {
    expect(postExamples(root)).toEqual({
      examples: { announcement: [], speaker: [], thanks: [], 'not-like-this': [] },
      skipped: [],
    });
  });

  it('each folder is its own list, by file name; an edit is seen at the next call', () => {
    put('announcement/2.md', 'Second\n');
    put('announcement/1.txt', 'First\n\nwith a gap');
    put('thanks/a.md', 'Thank you');
    expect(postExamples(root).examples).toMatchObject({
      announcement: [
        { name: '1.txt', text: 'First\n\nwith a gap' },
        { name: '2.md', text: 'Second' },
      ],
      speaker: [],
      thanks: [{ name: 'a.md', text: 'Thank you' }],
    });
    put('thanks/a.md', 'Thank you all');
    expect(postExamples(root).examples.thanks[0]?.text).toBe('Thank you all');
  });

  it('not-like-this: the first line says why, and is not part of the post', () => {
    put('not-like-this/a.md', 'Why: too many hashtags\n\nJoin us!');
    put('not-like-this/b.md', 'Join us!\nWhy: is not the first line');
    expect(postExamples(root).examples['not-like-this']).toEqual([
      { name: 'a.md', why: 'too many hashtags', text: 'Join us!' },
      { name: 'b.md', why: null, text: 'Join us!\nWhy: is not the first line' },
    ]);
  });

  it('what is not read is named, and a link is never followed', () => {
    put('speaker/post.docx', 'x');
    put('speaker/empty.md', ' \n');
    put('speaker/.DS_Store', 'x');
    put('speaker/long.txt', 'x'.repeat(100_001));
    writeFileSync(join(root, 'secret.md'), 'secret');
    symlinkSync(join(root, 'secret.md'), join(root, POSTS_DIR, 'speaker', 'link.md'));
    const r = postExamples(root);
    expect(r.examples.speaker).toEqual([]);
    expect(r.skipped).toEqual([
      'speaker/empty.md: empty',
      'speaker/link.md: not a file',
      'speaker/long.txt: larger than any post',
      'speaker/post.docx: not a .txt or .md file',
    ]);
  });
});
