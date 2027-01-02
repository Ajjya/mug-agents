import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MongoClient } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { plainTmpDir } from '../support/ignored-tmp.js';
import {
  ACCEPTED,
  addDocument,
  compare,
  nothing,
  PROGRAM_WRITES,
  publishable,
  readEnv,
  readPrivate,
} from '../support/real-content.js';

/**
 * Nothing real is in what git publishes. no-real-data-tracked.test.ts looks at WHERE files are; this one reads them, and
 * compares every name and line with private/, .env and the database. What counts, what cannot be seen, and what is
 * accepted and why: test/support/real-content.ts and docs/data-handling.md.
 */

const HERE = existsSync('private') || existsSync('.env');

describe('nothing real is in a tracked file', () => {
  it.skipIf(HERE)('NOT CHECKED: no private/ and no .env here, so nothing to compare with', () => {
    // Skipped, and says so, where there is nothing real to look for: a fresh clone.
  });

  it.runIf(HERE)(
    'no name, address, number, link, receipt line or sentence of private/, .env or the database',
    async () => {
      const real = nothing();
      if (existsSync('private')) readPrivate(real);
      else real.unread.push('private/ (not here)');
      const env = existsSync('.env') ? readFileSync('.env', 'utf8') : '';
      readEnv(real, env, readFileSync('.env.example', 'utf8'));
      const setting = (k: string): string | undefined =>
        new RegExp(`^${k}=["']?([^"'\\n]+)`, 'm').exec(env)?.[1]?.trim();
      const uri = setting('MONGODB_URI');
      const name = setting('MONGODB_DB');
      if (uri === undefined || name === undefined) real.unread.push('the database (none in .env)');
      else {
        // Mail, speakers and contacts are only there. Unreachable is a failure: the check could not be made.
        const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
        try {
          await client.connect().catch(() => {
            throw new Error(
              'NOT CHECKED: the database in .env cannot be reached. Start it, and run this again.',
            );
          });
          for (const c of await client.db(name).listCollections().toArray()) {
            // The saved steps of a run repeat what the other collections hold.
            if (c.name.startsWith('graph_')) real.left.push(`the database, ${c.name}`);
            else
              for await (const doc of client.db(name).collection(c.name).find())
                addDocument(real, c.name, doc);
          }
        } finally {
          await client.close();
        }
      }
      const files = publishable();
      const { found, unread } = compare(real, files, ACCEPTED);
      console.log(
        [
          `${String(files.length)} files and unpushed commits compared with ${String(real.texts)} private files and the database.`,
          `Could not be read, so NOT compared (a copy of the file would still be found): ${real.unread.join(', ') || 'nothing'}`,
          `Left out on purpose: ${real.left.join(', ') || 'nothing'}`,
        ].join('\n'),
      );
      expect(unread, 'tracked files this check cannot read').toEqual([]);
      expect(
        found.map((f) => `${f.where}  "${f.text}"  is ${f.as}`),
        'real content in what git publishes',
      ).toEqual([]);
    },
    120_000,
  );
});

describe('what the check finds', () => {
  const real = nothing();
  const root = join(plainTmpDir('real-content-'), 'private');
  mkdirSync(join(root, 'events/e1/receipts'), { recursive: true });
  mkdirSync(join(root, 'posts/speaker'), { recursive: true });
  writeFileSync(
    join(root, 'events/e1/receipts/draft.json'),
    JSON.stringify({
      lines: [{ text: 'OAT BAR HONEY 6X40G 7,31' }],
      flags: ['a flag of five words here'],
    }),
  );
  writeFileSync(
    join(root, 'posts/speaker/a.md'),
    'Seven grey herons walked past the old lighthouse.',
  );
  writeFileSync(join(root, 'photo.jpg'), Buffer.from([0xff, 0xd8, 0, 1]));
  readPrivate(real, root, () => {
    throw new Error('no text');
  });
  readEnv(real, 'BOT_TOKEN=abcdef-secret\nPORT=3000\n', 'BOT_TOKEN=\nPORT=3000\n');
  addDocument(real, 'speakers', { name: 'Odalys Penhallow', emails: ['odalys@penhallow.pt'] });
  addDocument(real, 'contacts', { name: 'Odalys', phone: '+351 911 222 333' });
  addDocument(real, 'events', { title: 'Four short words here' });

  const look = (path: string, text: string | Buffer, accepted = ACCEPTED): string[] =>
    compare(real, [{ path, bytes: Buffer.from(text) }], accepted).found.map((f) => f.where);

  it.each([
    ['a name, whatever the case', 'by ODALYS PENHALLOW'],
    ['an address', 'to <odalys@penhallow.pt>'],
    ['a phone number', 'call +351 911 222 333.'],
    ['a setting', 'token = abcdef-secret'],
    ['a line of a receipt', "text: 'Oat bar honey 6x40g 7,31'"],
    ['six words of a post', '// grey herons walked past the old barn'],
    ['a short title, whole', "title: 'Four Short Words Here'"],
  ])('%s, with its file and line', (_what, line) => {
    expect(new Set(look('src/a.ts', `one\n${line}\n`))).toEqual(new Set(['src/a.ts:2']));
  });

  it("a name in a file's name, and a private file copied under another one", () => {
    expect(look('docs/Odalys Penhallow.md', '')).toEqual(['docs/Odalys Penhallow.md (its name)']);
    expect(look('docs/logo.jpg', Buffer.from([0xff, 0xd8, 0, 1]))).toEqual(['docs/logo.jpg']);
  });

  it('not a first name alone, an unchanged setting, five words of a post, or a flag of the program', () => {
    expect(
      look('a.md', 'odalys\n3000\nherons walked past the old\na flag of five words here'),
    ).toEqual([]);
  });

  it('what it cannot read is said, on both sides', () => {
    expect(real.unread).toEqual(['photo.jpg']);
    const bytes = Buffer.from([0, 1, 2]);
    expect(compare(real, [{ path: 'a.bin', bytes }]).unread).toEqual(['a.bin']);
  });

  it('accepted: the phrase and its parts, never what stands beside it', () => {
    const accepted = [{ why: 'a test', phrases: ['Odalys Penhallow, organiser'] }];
    expect(look('a.md', 'Odalys Penhallow', accepted)).toEqual([]);
    expect(look('a.md', 'Odalys Penhallow, odalys@penhallow.pt', accepted)).toEqual(['a.md:1']);
  });

  it("the February title is accepted with the deck's label before it, and nothing else that stands beside it", () => {
    const from = join(plainTmpDir('real-content-deck-'), 'private');
    mkdirSync(join(from, 'deck/state'), { recursive: true });
    const title = 'Vector search in production';
    writeFileSync(
      join(from, 'deck/state/e1.json'),
      JSON.stringify({
        facts: [{ label: 'event title', value: title }, { value: 'moved to a barn' }],
      }),
    );
    const r = readPrivate(nothing(), from);
    const hits = (line: string, accepted = ACCEPTED): number =>
      compare(r, [{ path: 'a.ts', bytes: Buffer.from(line) }], accepted).found.length;
    expect(hits(`event title: ${title}`, [])).toBeGreaterThan(0);
    expect(hits(`on the image, event title: ${title} -> Vectors`)).toBe(0);
    expect(hits(`${title}, moved to a barn`)).toBeGreaterThan(0);
  });

  it('every accepted entry says why, and dates are accepted only alone', () => {
    for (const a of ACCEPTED) expect(a.why.length).toBeGreaterThan(20);
    const date = ACCEPTED.map((a) => a.phrases).filter((p) => p instanceof RegExp);
    const fine = (s: string): boolean => date.some((p) => p.test(s));
    expect(fine('wednesday 4 november 2026 18 00')).toBe(true);
    expect(fine('+351 911 222 333')).toBe(false);
    expect(fine('dinner on 4 november 2026')).toBe(false);
  });

  describe("a sentence the program writes into the record is not the organiser's", () => {
    const [written] = PROGRAM_WRITES;
    if (!written) throw new Error('no entry');
    const learn = (source: string, list = PROGRAM_WRITES) => {
      const from = join(plainTmpDir('real-content-own-'), 'private');
      mkdirSync(join(from, 'removed'), { recursive: true });
      writeFileSync(
        join(from, 'removed/speaker.json'),
        JSON.stringify({
          name: 'Odalys Penhallow',
          source,
          bio: 'She keeps nine lame donkeys near a disused quarry',
        }),
      );
      return readPrivate(nothing(), from, undefined, list);
    };
    const hits = (r: ReturnType<typeof nothing>, text: string) =>
      compare(r, [{ path: 'a.ts', bytes: Buffer.from(text) }]).found.length;

    it('alone it is not learned; what stands beside it in the same file is', () => {
      const r = learn(written.example);
      expect(hits(r, written.example)).toBe(0);
      expect(hits(r, 'keeps nine lame donkeys near a disused quarry')).toBeGreaterThan(0);
    });

    it('inside something a person wrote it is learned like any other words', () => {
      const r = learn(`${written.example}, after Odalys found it in a drawer`);
      expect(hits(r, written.example)).toBeGreaterThan(0);
    });

    it.each(PROGRAM_WRITES)(
      'still needed: a tracked file outside this check has it: $example',
      (e) => {
        expect(e.why.length).toBeGreaterThan(20);
        expect(e.is.test(e.example)).toBe(true);
        const own = ['test/support/real-content.ts', 'test/unit/no-real-content.test.ts'];
        const files = publishable().filter((f) => !own.includes(f.path));
        expect(compare(learn(e.example, []), files).found.map((f) => f.where)).not.toEqual([]);
      },
    );
  });

  it('git lists the files: this one is among them', () => {
    expect(spawnSync('git', ['--version']).status).toBe(0);
    expect(publishable().map((f) => f.path)).toContain('test/unit/no-real-content.test.ts');
  });
});
