import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * SPEC 5.3, enforced by shape. The raw body is stored and may be shown to the organiser, but it reaches
 * exactly one model call (the triage call, which receives the REDACTED text), and NOTHING downstream
 * reads it. Like no-delete.test.ts, this is a source scan: a new caller fails the build.
 *
 *  - `getRawBody` (the only door to the body) is mentioned only inside the inbox module and the inbox CLI;
 *  - the field `bodyText` is mentioned only there and in the domain schema that defines it;
 *  - the candidate path (candidates.ts) contains no body fetch at all;
 *  - nothing outside the inbox module and its CLI imports the inbox modules.
 */

function* files(dir: string): Generator<string> {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (path.endsWith('.ts')) yield path;
  }
}

const sources = [...files('src'), ...files('scripts')];
const insideInbox = (f: string): boolean => f.startsWith('src/inbox/') || f === 'scripts/inbox.ts';
/**
 * M4b, the one exception: a Gmail draft that replies quotes the original beneath it, so the drafts service
 * reads that one body, and the drafts module imports the inbox repository, error scrubber and credentials.
 * The quote goes into the organiser's own Drafts folder; no model is called anywhere in src/drafts/.
 */
const DRAFTS_BODY_READER = 'src/drafts/drafts.service.ts';
const insideDrafts = (f: string): boolean =>
  f.startsWith('src/drafts/') || f === 'scripts/drafts.ts';
/**
 * M4c, the second exception: task extraction is a second model call over a mail body, and it imports the inbox's
 * redaction, the action_required gate and the span check. It receives the stored REDACTED body, the same text
 * triage receives (docs/data-handling.md): never `bodyText`, never `getRawBody`, which the tests above still forbid
 * everywhere outside the inbox. Exactly this one file.
 */
const TASK_EXTRACTOR = 'src/tasks/extract.ts';
/**
 * M4c, and the only other file of the tasks module allowed to: the stored-mail reader. It reads through the inbox
 * repository, whose every read omits the raw body, and passes on `bodyRedacted` (and only for a message the gate
 * admits). It fetches nothing from Gmail and never names `bodyText` or `getRawBody`, which the tests above still
 * forbid outside the inbox.
 */
const TASK_MAIL_READER = 'src/tasks/task-mail.ts';
const TASKS_EXCEPTIONS = [TASK_EXTRACTOR, TASK_MAIL_READER];
/**
 * M5, the event record's one mail reader: `event suggest` proposes record fields from the mail linked to an event. It
 * reads through the inbox repositories (every read omits the raw body) and passes on `bodyRedacted` only. Exactly this
 * one file of src/events/ may import an inbox module.
 */
const EVENT_MAIL_READER = 'src/events/event-mail.ts';
/**
 * M9, the daily loop's script: it runs `inbox poll` and `inbox relink` on a schedule, as the inbox CLI does by hand. It
 * imports the inbox module, its service and its report formatting, and never names a body.
 */
const DAILY_SCRIPT = 'scripts/daily.ts';
/** M11, the Google sign-in: it needs the read-only scope and the token endpoint's address, and fetches no mail. */
const GMAIL_AUTH_SCRIPT = 'scripts/gmail-auth.ts';
const read = (f: string): string => readFileSync(f, 'utf8');

export const RAW_BODY_CALL = /\bgetRawBody\b/;
export const BODY_FIELD = /\bbodyText\b/;
export const BODY_FETCH = /\b(?:getFull|getRawBody|bodyText)\b|format\s*:\s*['"](?:full|raw)['"]/;
export const INBOX_IMPORT = /from\s+['"][^'"]*(?:\/inbox\/|inbox\.schema)[^'"]*['"]/;

describe('no downstream module can reach a raw body', () => {
  it('getRawBody is mentioned only inside the inbox module and the inbox CLI (and the M4b reply quote)', () => {
    const offenders = sources.filter(
      (f) => !insideInbox(f) && f !== DRAFTS_BODY_READER && RAW_BODY_CALL.test(read(f)),
    );
    expect(offenders).toEqual([]);
  });

  it('the drafts module reads a body in exactly one place, and calls no model', () => {
    const code = read(DRAFTS_BODY_READER)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(code.match(/\.getRawBody\(/g)).toHaveLength(1);
    const drafts = sources.filter(insideDrafts);
    expect(drafts.length).toBeGreaterThan(0);
    expect(drafts.filter((f) => /from\s+['"][^'"]*\/llm\//.test(read(f)))).toEqual([]);
  });

  it('the bodyText field is mentioned only there and in the domain schema that defines it', () => {
    const offenders = sources.filter(
      (f) => !insideInbox(f) && f !== 'src/domain/inbox.schema.ts' && BODY_FIELD.test(read(f)),
    );
    expect(offenders).toEqual([]);
  });

  it('nothing outside the inbox module and its CLI (and the drafts module) imports an inbox module', () => {
    const offenders = sources.filter(
      (f) =>
        !insideInbox(f) &&
        !insideDrafts(f) &&
        !TASKS_EXCEPTIONS.includes(f) &&
        f !== EVENT_MAIL_READER &&
        f !== DAILY_SCRIPT &&
        f !== GMAIL_AUTH_SCRIPT &&
        INBOX_IMPORT.test(read(f)),
    );
    expect(offenders).toEqual([]);
  });

  it('the Google sign-in script: the scope, the token endpoint and the .env line; no mail', () => {
    const imports = [
      ...read(GMAIL_AUTH_SCRIPT).matchAll(/from\s+['"]([^'"]*\/inbox\/[^'"]*)['"]/g),
    ];
    expect(imports.map((m) => m[1])).toEqual([
      '../src/inbox/gmail-api.http.js',
      '../src/inbox/env-line.js',
    ]);
    expect(BODY_FETCH.test(read(GMAIL_AUTH_SCRIPT))).toBe(false);
  });

  it('the daily script: poll and relink only; no body fetch, and only the inbox module, service, format and transport type', () => {
    const code = read(DAILY_SCRIPT);
    expect(BODY_FETCH.test(code)).toBe(false);
    const inboxImports = [...code.matchAll(/from\s+['"]([^'"]*\/inbox\/[^'"]*)['"]/g)].map(
      (m) => m[1],
    );
    expect(new Set(inboxImports)).toEqual(
      new Set([
        '../src/inbox/format.js',
        '../src/inbox/gmail.transport.js',
        '../src/inbox/inbox.module.js',
        '../src/inbox/inbox.service.js',
      ]),
    );
  });

  it('the task extractor reads only the redacted body: no bodyText, no getRawBody, no Gmail', () => {
    const code = read(TASK_EXTRACTOR);
    expect(BODY_FETCH.test(code)).toBe(false);
    expect(code).not.toMatch(/from\s+['"][^'"]*(?:gmail|imap|repositories)[^'"]*['"]/);
  });

  it('the tasks mail reader: no body fetch, no Gmail, and the inbox imports are only its repository and the gate', () => {
    const code = read(TASK_MAIL_READER);
    expect(BODY_FETCH.test(code)).toBe(false);
    expect(code).not.toMatch(/from\s+['"][^'"]*(?:gmail|imap)[^'"]*['"]/);
    const inboxImports = [...code.matchAll(/from\s+['"]([^'"]*\/inbox\/[^'"]*)['"]/g)].map(
      (m) => m[1],
    );
    expect(inboxImports).toEqual(['../inbox/repositories.js']);
    // Every other file of the tasks module imports no inbox module at all.
    const rest = sources.filter((f) => f.startsWith('src/tasks/') && !TASKS_EXCEPTIONS.includes(f));
    expect(rest.length).toBeGreaterThan(3);
    expect(rest.filter((f) => INBOX_IMPORT.test(read(f)))).toEqual([]);
  });

  it('the event mail reader: no body fetch, no Gmail, only the inbox repositories, and no model', () => {
    const code = read(EVENT_MAIL_READER);
    expect(BODY_FETCH.test(code)).toBe(false);
    expect(code).not.toMatch(/from\s+['"][^'"]*(?:gmail|imap|\/llm\/)[^'"]*['"]/);
    const inboxImports = [...code.matchAll(/from\s+['"]([^'"]*\/inbox\/[^'"]*)['"]/g)].map(
      (m) => m[1],
    );
    expect(inboxImports).toEqual(['../inbox/repositories.js']);
    const rest = sources.filter((f) => f.startsWith('src/events/') && f !== EVENT_MAIL_READER);
    expect(rest.length).toBeGreaterThan(3);
    expect(rest.filter((f) => INBOX_IMPORT.test(read(f)))).toEqual([]);
  });

  it('the candidate path has no body fetch, no body field and no raw-body access', () => {
    const text = read('src/inbox/candidates.ts');
    // Comments describe the guarantee; strip them so the scan looks at code.
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(BODY_FETCH.test(code)).toBe(false);
    expect(code).toContain('GmailMetadataClient');
    expect(code).not.toContain('GmailClient');
  });

  it('the Gmail transport gives the metadata client no way to read a body', () => {
    const text = read('src/inbox/gmail.transport.ts');
    const meta = /export interface GmailMetadataClient \{([\s\S]*?)\n\}/.exec(text)?.[1] ?? '';
    expect(meta).not.toBe('');
    expect(meta).not.toMatch(/getFull|body|raw|snippet/i);
    expect(
      /export interface GmailClient extends GmailMetadataClient \{[\s\S]*?getFull/.test(text),
    ).toBe(true);
  });

  it('listing requires a label id: an unscoped list is not expressible', () => {
    const text = read('src/inbox/gmail.transport.ts');
    expect(/export interface ListQuery \{[\s\S]*?labelId: string;/.test(text)).toBe(true);
    expect(/listMessageRefs\(query: ListQuery\)/.test(text)).toBe(true);
  });

  describe('the matchers themselves', () => {
    it.each([
      ['const raw = await repo.getRawBody(id);', RAW_BODY_CALL, true],
      ['message.bodyText.length', BODY_FIELD, true],
      ['await gmail.getFull(id)', BODY_FETCH, true],
      ["messages.get({ format: 'full' })", BODY_FETCH, true],
      ["messages.get({ format: 'metadata' })", BODY_FETCH, false],
      ['m.bodyRedacted', BODY_FIELD, false],
      ["import { x } from '../inbox/inbox.service.js';", INBOX_IMPORT, true],
      ["import { x } from '../domain/inbox.schema.js';", INBOX_IMPORT, true],
      ["import { x } from '../retrieval/ingest.js';", INBOX_IMPORT, false],
    ])('%s', (source, re, hit) => {
      expect(re.test(source)).toBe(hit);
    });
  });
});
