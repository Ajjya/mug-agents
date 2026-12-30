import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { Writable } from 'node:stream';
import { ImapFlow } from 'imapflow';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../src/config/env.schema.js';
import {
  DRAFTS_FOLDER,
  ImapDraftsWriter,
  READER_VERBS,
  RefusedImapCommandError,
  WRITER_VERBS,
  restrictCommands,
  type AppendSession,
} from '../../parked/drafts/drafts-imap.js';
import { DraftsService } from '../../parked/drafts/drafts.service.js';
import { messageIdempotencyKey } from '../../src/domain/message.schema.js';
import { AppLogger } from '../../src/logging/logger.module.js';
import { startFakeImapServer, type FakeImapServer } from '../support/fake-imap-server.js';
import { messageInput, speakerInput } from '../support/fixtures.js';
import {
  FIXTURE_WRITES,
  InMemoryContactsRepository,
  InMemoryInboundMessagesRepository,
  InMemoryMessagesRepository,
  InMemorySpeakersRepository,
  InMemoryTasksRepository,
} from '../support/in-memory.repositories.js';

/** M4b is off: the policy says `never`, asserted in autonomy.test.ts. Here the parked code runs as if it were on. */
vi.mock('../../src/approvals/autonomy.js', () => ({ requireAutonomy: () => 'auto' }));

/**
 * The REAL imapflow (2.12.1) against a fake IMAP server on localhost: what actually goes over the wire.
 * Nothing here talks to Gmail. The connection is built with the same options as the production one
 * (drafts-imap.ts: logger off, auto-IDLE off, the writer's allow-list), except TLS, which a localhost
 * fake has no certificate for.
 */

const USER = 'organiser.real@mug-lisbon.pt';
const APP_PASSWORD = 'abcd efgh ijkl mnop';
const COMPACT = 'abcdefghijklmnop';
const SECRETS = [APP_PASSWORD, COMPACT, USER];

let server: FakeImapServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

function realWriter(port: number, pass = APP_PASSWORD): ImapDraftsWriter {
  return new ImapDraftsWriter(
    // The real ImapFlow, typed as the narrowed session with no cast: the compiler checks they still match.
    (): AppendSession =>
      restrictCommands(
        new ImapFlow({
          host: '127.0.0.1',
          port,
          secure: false,
          auth: { user: USER, pass },
          logger: false,
          disableAutoIdle: true,
          connectionTimeout: 5000,
        }),
        WRITER_VERBS,
      ),
    SECRETS,
  );
}

describe('on the wire: an APPEND, and no SELECT, STORE or EXPUNGE (spec 4.1)', () => {
  it('a real push sends only session commands, LIST and one APPEND to [Gmail]/Drafts', async () => {
    server = await startFakeImapServer('ok');
    const writer = realWriter(server.port);
    const raw = Buffer.from('From: a@b.pt\r\nSubject: t\r\nMessage-ID: <x@b.pt>\r\n\r\nhello\r\n');
    const res = await writer.appendDraft(raw);
    await writer.close();
    expect(res).toEqual({ uid: 100, uidValidity: '7' });
    expect(server.appended).toHaveLength(1);
    expect(server.appended[0]?.equals(raw)).toBe(true);

    const verbs = server.commands.map((c) => c.split(' ')[0]);
    for (const v of verbs) expect(WRITER_VERBS.has(v ?? '')).toBe(true);
    expect(verbs).not.toContain('SELECT');
    expect(verbs).not.toContain('EXAMINE');
    expect(verbs.filter((v) => v === 'APPEND')).toHaveLength(1);
    expect(server.commands.find((c) => c.startsWith('APPEND'))).toMatch(
      /^APPEND "\[Gmail\]\/Drafts" \(\\Draft\) "[^"]+" \{\d+\}$/,
    );
    // INBOX and All Mail are in the server's LIST answer, never in anything the client sent.
    for (const c of server.commands) expect(c).not.toMatch(/INBOX|All Mail/i);
  });

  it('the allow-list stops a forbidden verb inside the real library, before it reaches the socket', async () => {
    const flow = restrictCommands(
      new ImapFlow({
        host: '127.0.0.1',
        port: 1,
        secure: false,
        logger: false,
        auth: { user: 'u', pass: 'p' },
      }),
      WRITER_VERBS,
    ) as unknown as { exec(command: string, attrs?: unknown): Promise<unknown> };
    for (const verb of [
      'SELECT',
      'EXAMINE',
      'STORE',
      'UID STORE',
      'EXPUNGE',
      'UID EXPUNGE',
      'COPY',
      'MOVE',
      'DELETE',
    ]) {
      await expect(flow.exec(verb, [])).rejects.toBeInstanceOf(RefusedImapCommandError);
    }
    const reader = restrictCommands(
      new ImapFlow({
        host: '127.0.0.1',
        port: 1,
        secure: false,
        logger: false,
        auth: { user: 'u', pass: 'p' },
      }),
      READER_VERBS,
    ) as unknown as { exec(command: string, attrs?: unknown): Promise<unknown> };
    for (const verb of ['SELECT', 'APPEND', 'STORE', 'UID STORE', 'EXPUNGE']) {
      await expect(reader.exec(verb, [])).rejects.toBeInstanceOf(RefusedImapCommandError);
    }
  });

  it('the allow-lists themselves', () => {
    for (const v of [
      'SELECT',
      'STORE',
      'EXPUNGE',
      'COPY',
      'MOVE',
      'DELETE',
      'CREATE',
      'RENAME',
      'EXAMINE',
    ]) {
      expect(WRITER_VERBS.has(v)).toBe(false);
    }
    for (const v of ['SELECT', 'STORE', 'EXPUNGE', 'APPEND', 'FETCH'])
      expect(READER_VERBS.has(v)).toBe(false);
    expect(DRAFTS_FOLDER).toBe('[Gmail]/Drafts');
  });
});

/** Everything a developer or a logger could see of an error. */
function everythingAbout(err: unknown): string {
  const e = err as Error;
  return [
    e.message,
    e.stack ?? '',
    inspect(e, { depth: null, showHidden: true }),
    JSON.stringify(e, Object.getOwnPropertyNames(e)),
  ].join('\n');
}

describe('the app password never reaches a log line or an error (spec 11)', () => {
  it('a refused LOGIN, echoed back by the server, leaves no credential in the error, the result or the debug log', async () => {
    server = await startFakeImapServer('reject-login');
    const lines: string[] = [];
    const logger = new AppLogger(
      parseEnv({
        NODE_ENV: 'test',
        MONGODB_URI: 'mongodb://x',
        MONGODB_DB: 'x',
        LOG_LEVEL: 'debug',
      }),
    );
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    (logger as unknown as { base: unknown }).base = pino({ level: 'trace' }, sink);

    // The problem is real: the server echoes the LOGIN with both credentials.
    const naked = new ImapFlow({
      host: '127.0.0.1',
      port: server.port,
      secure: false,
      auth: { user: USER, pass: APP_PASSWORD },
      logger: false,
    });
    const rawErr = await naked.connect().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(everythingAbout(rawErr)).toContain(APP_PASSWORD);

    // Through the drafts client and the service, at debug level.
    const messages = new InMemoryMessagesRepository();
    const speakers = new InMemorySpeakersRepository(FIXTURE_WRITES);
    const sp = await speakers.insert(speakerInput({ emails: ['w@teapot-analytics.pt'] }));
    const E = 'e'.repeat(24);
    await messages.insert(
      messageInput({
        eventId: E,
        speakerId: sp._id,
        kind: 'chase_abstract',
        idempotencyKey: messageIdempotencyKey(E, sp._id, 'chase_abstract', 1),
      }),
    );
    const port = server.port;
    const service = new DraftsService({
      messages,
      speakers,
      inbound: new InMemoryInboundMessagesRepository(),
      contacts: new InMemoryContactsRepository(),
      tasks: new InMemoryTasksRepository(),
      writer: () => realWriter(port),
      reader: () => {
        throw new Error('not used');
      },
      from: { address: USER },
      timeZone: 'Europe/Lisbon',
      log: (m, f) => {
        logger.debug(m, f ?? {});
      },
    });
    const report = await service.push({ write: true });
    await service.close();
    const outcome = report.outcomes[0];
    expect(outcome?.result).toBe('failed');
    const error = outcome?.result === 'failed' ? outcome.error : '';
    expect(error).toMatch(/Invalid credentials/);
    // What the CLI would do with it: print it, and log it at every level.
    logger.debug(error);
    logger.error(new Error(error));
    logger.verbose({ outcome });

    let thrown: unknown;
    try {
      await realWriter(port).appendDraft(Buffer.from('x'));
    } catch (e) {
      thrown = e;
    }
    logger.error(thrown);

    const everything = [error, JSON.stringify(report), everythingAbout(thrown), ...lines].join(
      '\n',
    );
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of [
      APP_PASSWORD,
      COMPACT,
      Buffer.from(`\0${USER}\0${COMPACT}`).toString('base64'),
    ]) {
      expect(everything).not.toContain(secret);
    }
  });
});

describe("imapflow's 'error' event after connect() (review finding)", () => {
  it('the real library, the socket reset mid-APPEND: the push fails cleanly, the claim stays, nothing crashes', async () => {
    server = await startFakeImapServer('drop-append');
    const messages = new InMemoryMessagesRepository();
    const speakers = new InMemorySpeakersRepository(FIXTURE_WRITES);
    const sp = await speakers.insert(speakerInput({ emails: ['w@teapot-analytics.pt'] }));
    const E = 'e'.repeat(24);
    const m = await messages.insert(
      messageInput({
        eventId: E,
        speakerId: sp._id,
        kind: 'chase_abstract',
        idempotencyKey: messageIdempotencyKey(E, sp._id, 'chase_abstract', 1),
      }),
    );
    const port = server.port;
    const service = new DraftsService({
      messages,
      speakers,
      inbound: new InMemoryInboundMessagesRepository(),
      contacts: new InMemoryContactsRepository(),
      tasks: new InMemoryTasksRepository(),
      writer: () => realWriter(port),
      reader: () => {
        throw new Error('not used');
      },
      from: { address: USER },
      timeZone: 'Europe/Lisbon',
    });
    // Without a listener, the emitted error would be thrown out of the socket handler: an uncaught exception
    // that vitest reports and that, in the CLI, kills the process before any finally runs.
    const report = await service.push({ write: true });
    await service.close();
    expect(report.outcomes).toMatchObject([{ messageId: m._id, result: 'failed' }]);
    const error = report.outcomes[0]?.result === 'failed' ? report.outcomes[0].error : '';
    expect(error).toMatch(/^Drafts APPEND failed: /);
    for (const secret of SECRETS) expect(error).not.toContain(secret);
    // The claim is left for the next push to settle (it checks Gmail first); nothing was recorded as appended.
    const stored = await messages.findById(m._id);
    expect(stored?.rfcMessageIdGenerated).toBeDefined();
    expect(stored?.appendedAt).toBeUndefined();
  });
});

describe('the parked client, by its source', () => {
  it('has one append call, to DRAFTS_FOLDER, which is the Drafts folder', () => {
    const code = readFileSync('parked/drafts/drafts-imap.ts', 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    expect([...code.matchAll(/\.append\s*\(([^,)]*)/g)].map((m) => m[1]?.trim())).toEqual([
      'DRAFTS_FOLDER',
    ]);
    expect(code).toMatch(/export const DRAFTS_FOLDER = '\[Gmail\]\/Drafts';/);
    expect(code.match(/DRAFTS_FOLDER\s*=/g)).toHaveLength(1);
    expect(code).not.toMatch(
      /\bmessage(?:Delete|Copy|Move|Flags\w+)\s*\(|\bmailbox(?:Create|Delete|Rename)\s*\(/,
    );
  });
});
