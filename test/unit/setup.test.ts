import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { readEnv } from '../../src/config/env.schema.js';
import { SIGNATURE_PATH, TEMPLATE_PATH } from '../../src/events/expense-workbook.js';
import { fileStates } from '../../src/events/needed-files.js';
import { POST_FOLDERS, POSTS_DIR } from '../../src/events/post-examples.js';
import { EXAMPLE_KEY, renderSetup, setupItems } from '../../src/setup/setup.js';

/** `npm run init`: the first thing anyone who clones this sees. */

let root: string;
const PATHS = { DECK_KIT: 'kit.pptx', DECK_PYTHON: 'python', DECK_SOFFICE: 'soffice' };
const FULL: Record<string, string> = {
  ...PATHS,
  MONGODB_URI: 'mongodb://localhost:27017',
  MONGODB_DB: 'x_dev',
  OLLAMA_API_KEY: 'secret-key',
  TELEGRAM_BOT_TOKEN: 'secret-token',
  TELEGRAM_OWNER_CHAT_ID: '4242',
  GMAIL_LABEL: 'a',
  GMAIL_CANDIDATE_LABEL: 'b',
  GMAIL_API_CLIENT_ID: 'secret-id',
  GMAIL_API_CLIENT_SECRET: 'secret-secret',
  GMAIL_API_REFRESH_TOKEN: 'secret-refresh',
  IMAP_USER: 'ada@example.org',
  ORGANISER_NAME: 'Ada Example',
  ORGANISER_PHONE: '1',
  ORGANISER_POSTAL_ADDRESS: 'Example Street',
};
const put = (path: string, bytes: string | Buffer = 'x'): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), bytes);
};
const missing = (env: Record<string, string>): string[] =>
  setupItems(root, readEnv(env))
    .filter((i) => i.missing !== undefined)
    .map((i) => i.name);
const fill = (): void => {
  for (const p of ['.env', TEMPLATE_PATH, ...Object.values(PATHS)]) put(p);
  for (const f of Object.keys(POST_FOLDERS)) put(`${POSTS_DIR}/${f}/one.md`);
  put(SIGNATURE_PATH, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'setup-'));
});

describe('npm run init', () => {
  it('with nothing filled in, says each thing, what it is for and what to do, and writes nothing', () => {
    const items = setupItems(root, readEnv(PATHS));
    expect(items.every((i) => i.missing)).toBe(true);
    const text = renderSetup(items);
    expect(text).not.toContain('Present');
    for (const i of items) expect(text).toContain(`✗ ${i.name}\n      ${i.use}\n      → `);
    expect(readdirSync(root)).toEqual([]);
  });

  it('every file an output waits for is in it, in the words of the one table', () => {
    const text = renderSetup(setupItems(root, readEnv(PATHS)));
    for (const f of fileStates(root, PATHS)) {
      expect(text).toContain(f.path);
      expect(text).toContain(f.use);
    }
  });

  it('with everything there, nothing is missing, and no value is printed', () => {
    fill();
    expect(missing(FULL)).toEqual([]);
    const text = renderSetup(setupItems(root, readEnv(FULL)));
    expect(text).not.toContain('Missing');
    for (const secret of ['secret-', '4242', 'ada@', 'Ada', 'Street', '27017'])
      expect(text).not.toContain(secret);
  });

  it('of settings that go together, names only the ones not there; a blank one is not there', () => {
    fill();
    expect(missing({ ...FULL, TELEGRAM_OWNER_CHAT_ID: ' ', MONGODB_DB: '' })).toEqual([
      'MONGODB_DB',
      'TELEGRAM_OWNER_CHAT_ID',
    ]);
  });

  it('a value that is not valid is said once, with why, and the rest is still read', () => {
    fill();
    const items = setupItems(root, readEnv({ ...FULL, MONGODB_URI: 'localhost', PORT: 'x' }));
    expect(items.filter((i) => i.missing).map((i) => i.name)).toEqual(['PORT', 'MONGODB_URI']);
    expect(items.find((i) => i.name === 'MONGODB_URI')?.missing).toContain('must start with');
  });

  it('asks for what the chosen mail transport needs', () => {
    fill();
    const { GMAIL_API_REFRESH_TOKEN: _, ...env } = FULL;
    expect(missing(env)).toEqual(['GMAIL_API_REFRESH_TOKEN']);
    expect(missing({ ...env, MAIL_TRANSPORT: 'imap' })).toEqual(['IMAP_APP_PASSWORD']);
  });

  it('.env.example copied as it is: its key is not a key', () => {
    expect(readFileSync('.env.example', 'utf8')).toContain(`OLLAMA_API_KEY=${EXAMPLE_KEY}\n`);
    fill();
    expect(missing({ ...FULL, OLLAMA_API_KEY: EXAMPLE_KEY })).toEqual(['OLLAMA_API_KEY']);
  });

  it('an empty folder of examples is none', () => {
    fill();
    root = mkdtempSync(join(tmpdir(), 'setup-'));
    put(`${POSTS_DIR}/announcement/.DS_Store`);
    expect(missing(FULL)).toContain(`${POSTS_DIR}/announcement/`);
  });

  it('before npm ci it says to run that, not that tsc is not found', () => {
    mkdirSync(join(root, 'scripts'));
    copyFileSync('scripts/installed.mjs', join(root, 'scripts/installed.mjs'));
    const r = spawnSync(process.execPath, [join(root, 'scripts/installed.mjs')], {
      encoding: 'utf8',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('npm ci');
  });
});
