import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The organiser's own posts, for a chat to write the next one from: text files under private/posts/, edited by hand in
 * any editor. Read from the disk at every call; nothing here writes them, and nothing in the app writes a post.
 */

export const POSTS_DIR = 'private/posts';

/** The folders, and what the chat uses each for: `npm run init` says it. */
export const POST_FOLDERS = {
  announcement: 'announcements you have published: a chat writes the next one to sound like them',
  speaker:
    'posts you have published about one speaker and their talk: a chat writes the next one from them',
  thanks: 'thank-you posts you have published after an event: a chat writes the next one from them',
  'not-like-this':
    'posts that did not work: one bad example shows a chat what to avoid, which more good ones cannot',
} as const;
export type PostFolder = keyof typeof POST_FOLDERS;
const FOLDERS = Object.keys(POST_FOLDERS) as PostFolder[];

export interface PostExample {
  /** The file's name. */
  name: string;
  text: string;
  /** Only in not-like-this: what its first line, "Why: ...", says. Null when it has none. */
  why?: string | null;
}

export interface PostExamples {
  examples: Record<PostFolder, PostExample[]>;
  /** Files that are there and were not read, and why. */
  skipped: string[];
}

/** Far more than any post. */
const MAX_BYTES = 100_000;
const WHY = /^\s*why:[ \t]*(.+)\r?\n?/i;

export function postExamples(root: string): PostExamples {
  const examples: PostExamples['examples'] = {
    announcement: [],
    speaker: [],
    thanks: [],
    'not-like-this': [],
  };
  const skipped: string[] = [];
  for (const folder of FOLDERS) {
    const dir = join(root, POSTS_DIR, folder);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith('.')) continue;
      const path = join(dir, name);
      const st = lstatSync(path);
      const why = !st.isFile()
        ? 'not a file'
        : !/\.(?:txt|md)$/i.test(name)
          ? 'not a .txt or .md file'
          : st.size > MAX_BYTES
            ? 'larger than any post'
            : undefined;
      if (why) {
        skipped.push(`${folder}/${name}: ${why}`);
        continue;
      }
      const text = readFileSync(path, 'utf8').trim();
      if (text === '') skipped.push(`${folder}/${name}: empty`);
      else if (folder === 'not-like-this')
        examples[folder].push({
          name,
          why: WHY.exec(text)?.[1]?.trim() ?? null,
          text: text.replace(WHY, '').trim(),
        });
      else examples[folder].push({ name, text });
    }
  }
  return { examples, skipped };
}
