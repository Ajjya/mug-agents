import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * SOURCE SCANS for the access model over IMAP (spec 1, like no-delete.test.ts for deletion):
 *  - nothing in src/ or scripts/ can write to the mailbox: no APPEND, STORE, EXPUNGE, COPY, MOVE, no flag,
 *    label, folder or message change, and no raw command escape hatch;
 *  - the ONE place a folder is opened is the read-only lock inside the client, and INBOX and the
 *    `[Gmail]/...` folders (All Mail above all) are named in exactly one file, the deny-list.
 * Comments are stripped first, so prose that explains the rule cannot trip it or hide a violation.
 */

function* sourceFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* sourceFiles(path);
    else if (path.endsWith('.ts')) yield path;
  }
}

const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

/** imapflow methods that change a mailbox, and the protocol verbs themselves. */
export const IMAP_WRITE_METHOD =
  /\b(?:append|messageDelete|messageFlagsAdd|messageFlagsSet|messageFlagsRemove|messageCopy|messageMove|setFlagColor|mailboxCreate|mailboxDelete|mailboxRename|mailboxSubscribe|mailboxUnsubscribe|idle)\s*\(/;
export const IMAP_WRITE_VERB =
  /['"`]\s*(?:UID\s+)?(?:APPEND|STORE|EXPUNGE|COPY|MOVE|DELETE|CREATE|RENAME)\b/i;
/** The raw-command escape hatch of the library. */
export const IMAP_RAW_COMMAND = /\b(?:session|client|imap|s)\.exec\s*\(/;

export const writesToMailbox = (source: string): boolean => {
  const code = stripComments(source);
  return IMAP_WRITE_METHOD.test(code) || IMAP_WRITE_VERB.test(code) || IMAP_RAW_COMMAND.test(code);
};

const targets = [...sourceFiles('src'), ...sourceFiles('scripts')];

/** M4b: the ONE file allowed a mailbox write, and only an APPEND to the Drafts folder. */
const DRAFTS_IMAP = join('src', 'drafts', 'drafts-imap.ts');

describe('no APPEND, STORE or EXPUNGE (or any other write) anywhere in src/ or scripts/', () => {
  it('contains no write method, no write verb, no raw command (outside the drafts write client)', () => {
    const offenders = targets.filter(
      (f) => f !== DRAFTS_IMAP && writesToMailbox(readFileSync(f, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });

  it('the drafts write client makes exactly one write: APPEND to DRAFTS_FOLDER, and nothing else', () => {
    const code = stripComments(readFileSync(DRAFTS_IMAP, 'utf8'));
    const calls = [...code.matchAll(/\.append\s*\(([^,)]*)/g)].map((m) => m[1]?.trim());
    expect(calls).toEqual(['DRAFTS_FOLDER']);
    // The folder constant is the Drafts folder, and nothing reassigns it.
    expect(code).toMatch(/export const DRAFTS_FOLDER = '\[Gmail\]\/Drafts';/);
    expect(code.match(/DRAFTS_FOLDER\s*=/g)).toHaveLength(1);
    // Remove the three sanctioned mentions (the session type's declaration, the one call, the verb on the
    // writer's allow-list); what is left must pass the same scan as every other file.
    const rest = code
      .replace(/\bappend\(\s*path: string,/, '')
      .replace(/\.append\(DRAFTS_FOLDER,/, '')
      .replace(/'APPEND'\]\)/, '])');
    expect(writesToMailbox(rest)).toBe(false);
  });

  describe('the matcher itself', () => {
    it.each([
      ['await client.append("Drafts", raw)', true],
      ['await client.messageFlagsAdd(uid, ["\\\\Seen"])', true],
      ['await client.messageDelete(uid)', true],
      ['await client.messageCopy(uid, "mug-agents")', true],
      ['await client.mailboxCreate("x")', true],
      ['await s.exec("STORE", attrs)', true],
      ['const verb = "UID STORE"', true],
      ["const verb = 'EXPUNGE'", true],
      ['await s.fetch(uids, query, { uid: true })', false],
      ['await s.getMailboxLock(path, { readOnly: true })', false],
      ['// we never call client.append or STORE here', false],
      ['/* messageDelete is banned */ const x = 1;', false],
      ['const m = /^references:\\s*(.*)$/im.exec(text);', false], // a RegExp, not the library
    ])('%s', (source, hit) => {
      expect(writesToMailbox(source)).toBe(hit);
    });
  });
});

describe('INBOX and [Gmail]/All Mail are never opened', () => {
  it('a folder is opened by exactly one call, with readOnly: true (EXAMINE), and never through mailboxOpen', () => {
    const calls = targets.flatMap((f) => {
      const code = stripComments(readFileSync(f, 'utf8'));
      return [...code.matchAll(/getMailboxLock\s*\(([^)]*)\)/g)].map((m) => ({ f, args: m[1] }));
    });
    // The session interfaces declare it; the inbox client calls it once, the drafts reader (M4b) once.
    const real = calls.filter((c) => !/:\s*string/.test(c.args ?? ''));
    expect(real.map((c) => c.f).sort()).toEqual(
      [expect.stringContaining('drafts-imap.ts'), expect.stringContaining('imap.client.ts')].sort(),
    );
    for (const c of real) expect(c.args).toMatch(/readOnly:\s*true/);
    const inbox = real.find((c) => c.f.endsWith('imap.client.ts'));
    expect(inbox?.args).toMatch(/^\s*path\b/); // a variable that passed the guard, never a literal
    const drafts = real.find((c) => c.f.endsWith('drafts-imap.ts'));
    expect(drafts?.args).toMatch(/^\s*DRAFTS_FOLDER\s*,/); // the Drafts folder, nothing else
    const open = targets.filter((f) =>
      /\bmailboxOpen\s*\(|\.select\s*\(/.test(stripComments(readFileSync(f, 'utf8'))),
    );
    expect(open).toEqual([]);
  });

  it('no file names INBOX or a [Gmail] folder as a literal (only the lower-cased deny-list does)', () => {
    // A string literal that IS one of those folder names (the deny-list itself compares lower-cased).
    const FOLDER_LITERAL = /(['"`])(?:INBOX|\[Gmail\](?:\/[^'"`]*)?)\1/g;
    // M4b: the drafts client names exactly one, '[Gmail]/Drafts', exactly once (its DRAFTS_FOLDER).
    const named = targets.flatMap((f) =>
      [...stripComments(readFileSync(f, 'utf8')).matchAll(FOLDER_LITERAL)].map((m) => ({
        f,
        literal: m[0],
      })),
    );
    expect(named).toEqual([{ f: DRAFTS_IMAP, literal: "'[Gmail]/Drafts'" }]);
    // ...and the deny-list, which compares lower-cased, is where the rule lives.
    expect(readFileSync('src/inbox/folders.ts', 'utf8')).toMatch(/'inbox'[\s\S]*'\[gmail\]/);
  });

  it('the guard runs BEFORE the lock in the client', () => {
    const code = stripComments(readFileSync('src/inbox/imap.client.ts', 'utf8'));
    const guard = code.indexOf('isForbiddenFolder(path)');
    const lock = code.indexOf('await s.getMailboxLock(path');
    expect(guard).toBeGreaterThan(-1);
    expect(lock).toBeGreaterThan(guard);
  });
});

/**
 * M11 brought the Gmail API back as a second transport, so OAuth is allowed again, in the files that need it and with
 * one scope. (From 19 Nov to M11 this scan refused any trace of it.)
 */
describe('OAuth: only where the Gmail API transport needs it, and read-only', () => {
  const files = [...targets, 'package.json', '.env.example'];
  const TRACE =
    /googleapis|google-auth-library|OAuth2Client|refresh[_-]?token|client[_-]?secret|gmail\.readonly/i;
  const ALLOWED = [
    '.env.example',
    join('scripts', 'gmail-auth.ts'),
    join('scripts', 'inbox.ts'), // names the variables in its usage text
    join('src', 'config', 'env.schema.ts'),
    join('src', 'inbox', 'gmail-api.client.ts'),
    join('src', 'inbox', 'gmail-api.http.ts'),
    join('src', 'inbox', 'inbox.config.ts'),
  ];

  it('no other file mentions it', () => {
    const found = files.filter((f) => TRACE.test(readFileSync(f, 'utf8')));
    expect(found.filter((f) => !ALLOWED.includes(f))).toEqual([]);
  });

  it('the one scope anywhere is gmail.readonly', () => {
    const scopes = files.flatMap((f) =>
      [
        ...readFileSync(f, 'utf8').matchAll(/googleapis\.com\/auth\/([\w.]+)|mail\.google\.com/g),
      ].map((m) => m[1]),
    );
    expect(scopes).toEqual(['gmail.readonly']);
  });

  it('the API is reached from one file, whose only method besides the token request is GET', () => {
    const reach = targets.filter((f) => readFileSync(f, 'utf8').includes('gmail.googleapis.com'));
    expect(reach).toEqual([join('src', 'inbox', 'gmail-api.http.ts')]);
    const code = stripComments(readFileSync(reach[0] ?? '', 'utf8'));
    expect(code.match(/method:/g)).toHaveLength(1);
    expect(code).toMatch(/send\(TOKEN_ENDPOINT, \{\s*method: 'POST'/);
  });
});
