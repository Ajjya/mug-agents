import { ImapFlow } from 'imapflow';
import {
  SessionErrors,
  sanitizeTransportError,
  type EmitsErrors,
} from '../../src/inbox/gmail.errors.js';
import type { ImapCredentials } from '../../src/inbox/inbox.config.js';

/**
 * PARKED (M4b is off since 30 Dec 2026; see README.md here): nothing in src/ or scripts/ imports this.
 *
 * Gmail's Drafts folder over IMAP: the ONLY write this code makes to a mailbox, and the one folder it writes to. Two clients, each with the least it needs, and neither is the inbox's client behind a flag:
 *
 *  - {@link ImapDraftsWriter} can APPEND to `[Gmail]/Drafts` and nothing else. It has no method that
 *    selects, stores, expunges or deletes, and the session type it holds has none either, so such a call
 *    does not compile. APPEND needs no selected mailbox, and this client never selects one.
 *  - {@link ImapDraftsReader} opens `[Gmail]/Drafts` READ-ONLY (EXAMINE) to say whether a draft we
 *    appended is still there (`drafts status`). It searches; it fetches no message and changes nothing.
 *
 * Underneath both, every IMAP command the library issues passes through {@link restrictCommands}: a verb
 * outside the client's allow-list (SELECT, STORE, EXPUNGE, COPY, ... for both; APPEND for the reader) is
 * refused before it reaches the socket. INBOX and `[Gmail]/All Mail` are never named by either.
 *
 * Library: imapflow 2.12.1. `append(path, content, flags, idate)` resolves to
 * `{ destination, uid?, uidValidity?, seq? }`; `uid`/`uidValidity` come from the APPENDUID response code
 * (UIDPLUS), and `seq` only when the destination is the selected mailbox, which here it never is.
 */

/** The Gmail system folder drafts live in. Named here and nowhere else. */
export const DRAFTS_FOLDER = '[Gmail]/Drafts';

/**
 * The longest an APPEND may take. Past it the writer CLOSES the connection (not LOGOUT: that would queue behind
 * the hung command), so no APPEND of this process can still be running afterwards, and the claim's stale window
 * (drafts.service.ts STALE_CLAIM_MS, five times this) outlives every APPEND a push can have started.
 */
export const APPEND_TIMEOUT_MS = 2 * 60 * 1000;

/** What the server confirmed about an appended draft. */
export interface AppendedDraft {
  uid?: number;
  /** As a decimal string: the library returns a bigint. */
  uidValidity?: string;
}

/** The write client's whole surface. */
export interface DraftsWriter {
  /** APPEND `raw` (an RFC 5322 message) to the Drafts folder with the `\Draft` flag. */
  appendDraft(raw: Buffer): Promise<AppendedDraft>;
  close(): Promise<void>;
}

/** Where a draft we appended is now. */
export type DraftLocation =
  | { state: 'present'; uid: number }
  /** Not under its UID, but a message with its Message-ID is (Gmail re-saves an edited draft). */
  | { state: 'replaced'; uid: number }
  | { state: 'missing' };

export interface DraftsReader {
  locate(draft: { messageId: string; uid?: number; uidValidity?: string }): Promise<DraftLocation>;
  close(): Promise<void>;
}

interface ListedFolder {
  path: string;
  specialUse?: string | undefined;
}

/**
 * What the writer uses of an IMAP connection: connect, LIST, APPEND, LOGOUT. Nothing that selects. ImapFlow is
 * assigned to it with no cast (fromCredentials), so the compiler checks that the library still matches it; the
 * narrowing is a compile-time fence only, and the runtime one is restrictCommands.
 */
export interface AppendSession extends EmitsErrors {
  connect(): Promise<unknown>;
  list(): Promise<ListedFolder[]>;
  append(
    path: string,
    content: Buffer,
    flags: string[],
    idate: Date,
  ): Promise<
    { destination: string; uid?: number | undefined; uidValidity?: bigint | undefined } | false
  >;
  logout(): Promise<unknown>;
  /** Drops the connection at once (the socket, not a command): how a hung APPEND is abandoned. */
  close(): void;
}

/** What the reader uses: a READ-ONLY lock (EXAMINE) and SEARCH. */
export interface ExamineSession extends EmitsErrors {
  connect(): Promise<unknown>;
  list(): Promise<ListedFolder[]>;
  getMailboxLock(path: string, options: { readOnly: true }): Promise<{ release(): void }>;
  readonly mailbox:
    | false
    | {
        path?: string | undefined;
        uidValidity: bigint | number | string;
        readOnly?: boolean | undefined;
      };
  /** imapflow resolves to `undefined` as well as `false` when there is nothing to report: both read as none. */
  search(
    query: Record<string, unknown>,
    options: { uid: true },
  ): Promise<number[] | false | undefined>;
  logout(): Promise<unknown>;
}

/** Session setup and teardown, common to both clients. */
const SESSION_VERBS = [
  'CAPABILITY',
  'STARTTLS',
  'LOGIN',
  'AUTHENTICATE',
  'ID',
  'ENABLE',
  'NAMESPACE',
  'COMPRESS',
  'LIST',
  'LSUB',
  'NOOP',
  'LOGOUT',
] as const;
export const WRITER_VERBS: ReadonlySet<string> = new Set([...SESSION_VERBS, 'APPEND']);
export const READER_VERBS: ReadonlySet<string> = new Set([...SESSION_VERBS, 'EXAMINE', 'SEARCH']);

export class RefusedImapCommandError extends Error {
  constructor(public readonly verb: string) {
    super(`refused IMAP command ${verb}: not on this client's allow-list`);
    this.name = 'RefusedImapCommandError';
  }
}

/**
 * Installs the allow-list on an imapflow connection. Every command the library sends goes through its
 * internal `exec(command, attributes, options)` (APPEND, SELECT, EXAMINE, UID STORE, EXPUNGE alike), so
 * that is where a refused verb is stopped: before a tag is written to the socket.
 */
export function restrictCommands<T extends object>(flow: T, allowed: ReadonlySet<string>): T {
  const target = flow as { exec?: (command: unknown, ...rest: unknown[]) => Promise<unknown> };
  const original = target.exec;
  if (typeof original !== 'function') {
    throw new Error('the IMAP library has no exec(): the command allow-list cannot be installed');
  }
  target.exec = function guarded(this: unknown, command: unknown, ...rest: unknown[]) {
    const verb = String(command)
      .trim()
      .toUpperCase()
      .replace(/^UID\s+/, '');
    if (!allowed.has(verb)) return Promise.reject(new RefusedImapCommandError(verb));
    return original.call(this, command, ...rest);
  };
  return flow;
}

function imapFlow(creds: ImapCredentials, allowed: ReadonlySet<string>): ImapFlow {
  return restrictCommands(
    new ImapFlow({
      host: creds.host,
      port: creds.port,
      secure: true,
      auth: { user: creds.user, pass: creds.appPassword },
      logger: false, // the protocol log carries the LOGIN line
      disableAutoIdle: true,
    }),
    allowed,
  );
}

const secretsOf = (creds: ImapCredentials): string[] => [
  creds.appPassword,
  creds.appPassword.replaceAll(/\s+/g, ''),
  creds.user,
];

/** LIST must show the folder, flagged `\Drafts`: a renamed or missing Drafts folder is refused, never guessed. */
async function requireDraftsFolder(s: { list(): Promise<ListedFolder[]> }): Promise<void> {
  const found = (await s.list()).find((f) => f.path === DRAFTS_FOLDER);
  if (!found) throw new Error(`${DRAFTS_FOLDER} is not in this mailbox's folder list`);
  if (found.specialUse !== '\\Drafts') {
    throw new Error(`${DRAFTS_FOLDER} is not flagged \\Drafts: refusing to write to it`);
  }
}

export class ImapDraftsWriter implements DraftsWriter {
  private session: AppendSession | undefined;
  private checked = false;
  /** imapflow's 'error' event, listened to from before connect(): see SessionErrors. */
  private readonly errors = new SessionErrors();

  constructor(
    private readonly connect: () => AppendSession,
    private readonly secrets: readonly string[] = [],
    private readonly appendTimeoutMs: number = APPEND_TIMEOUT_MS,
  ) {}

  static fromCredentials(creds: ImapCredentials): ImapDraftsWriter {
    return new ImapDraftsWriter(
      (): AppendSession => imapFlow(creds, WRITER_VERBS),
      secretsOf(creds),
    );
  }

  private async ready(): Promise<AppendSession> {
    if (this.session && this.errors.isBroken(this.session)) {
      this.session = undefined; // its socket is gone: imapflow closed it when it emitted the error
      this.checked = false;
    }
    if (!this.session) {
      const s = this.errors.watch(this.connect());
      await s.connect();
      this.session = s;
    }
    if (!this.checked) {
      await requireDraftsFolder(this.session);
      this.checked = true;
    }
    return this.session;
  }

  async appendDraft(raw: Buffer): Promise<AppendedDraft> {
    try {
      return await this.errors.during(() => this.appendNow(raw));
    } catch (err) {
      throw sanitizeTransportError('Drafts APPEND', err, this.secrets);
    }
  }

  private async appendNow(raw: Buffer): Promise<AppendedDraft> {
    const s = await this.ready();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        // The connection goes, so this APPEND cannot complete later and race a re-append under the same Message-ID.
        if (this.session === s) this.session = undefined;
        this.checked = false;
        s.close();
        reject(
          new Error(
            `the APPEND did not answer within ${String(Math.round(this.appendTimeoutMs / 1000))} s: connection closed`,
          ),
        );
      }, this.appendTimeoutMs);
    });
    const appending = s.append(DRAFTS_FOLDER, raw, ['\\Draft'], new Date());
    appending.catch(() => undefined); // abandoned on timeout: its later rejection is not unhandled
    let res: Awaited<typeof appending>;
    try {
      res = await Promise.race([appending, deadline]);
    } finally {
      clearTimeout(timer);
    }
    if (res === false) throw new Error('the server did not accept the APPEND');
    if (res.destination !== DRAFTS_FOLDER) {
      throw new Error(`the APPEND landed in an unexpected folder`);
    }
    return {
      ...(res.uid !== undefined ? { uid: res.uid } : {}),
      ...(res.uidValidity !== undefined ? { uidValidity: res.uidValidity.toString() } : {}),
    };
  }

  async close(): Promise<void> {
    const s = this.session;
    this.session = undefined;
    if (s) await s.logout().catch(() => undefined);
  }
}

export class ImapDraftsReader implements DraftsReader {
  private session: ExamineSession | undefined;
  /** imapflow's 'error' event, listened to from before connect(): see SessionErrors. */
  private readonly errors = new SessionErrors();

  constructor(
    private readonly connect: () => ExamineSession,
    private readonly secrets: readonly string[] = [],
  ) {}

  static fromCredentials(creds: ImapCredentials): ImapDraftsReader {
    return new ImapDraftsReader(
      (): ExamineSession => imapFlow(creds, READER_VERBS),
      secretsOf(creds),
    );
  }

  async locate(draft: {
    messageId: string;
    uid?: number;
    uidValidity?: string;
  }): Promise<DraftLocation> {
    try {
      return await this.errors.during(() => this.search(draft));
    } catch (err) {
      throw sanitizeTransportError('EXAMINE/SEARCH', err, this.secrets);
    }
  }

  private async search(draft: {
    messageId: string;
    uid?: number;
    uidValidity?: string;
  }): Promise<DraftLocation> {
    if (this.session && this.errors.isBroken(this.session)) this.session = undefined;
    if (!this.session) {
      const s = this.errors.watch(this.connect());
      await s.connect();
      await requireDraftsFolder(s);
      this.session = s;
    }
    const s = this.session;
    const lock = await s.getMailboxLock(DRAFTS_FOLDER, { readOnly: true });
    try {
      if (s.mailbox && s.mailbox.readOnly === false) {
        throw new Error(`${DRAFTS_FOLDER} was opened read-write: stopping`);
      }
      const validity = s.mailbox ? String(s.mailbox.uidValidity) : '';
      if (draft.uid !== undefined && draft.uidValidity === validity) {
        const byUid = (await s.search({ uid: String(draft.uid) }, { uid: true })) || [];
        if (byUid.includes(draft.uid)) return { state: 'present', uid: draft.uid };
      }
      const byId =
        (await s.search({ header: { 'message-id': draft.messageId } }, { uid: true })) || [];
      const uid = byId.sort((a, b) => a - b).at(-1);
      if (uid === undefined) return { state: 'missing' };
      return uid === draft.uid ? { state: 'present', uid } : { state: 'replaced', uid };
    } finally {
      lock.release();
    }
  }

  async close(): Promise<void> {
    const s = this.session;
    this.session = undefined;
    if (s) await s.logout().catch(() => undefined);
  }
}
