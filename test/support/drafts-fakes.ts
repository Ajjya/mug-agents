import { EventEmitter } from 'node:events';
import type { AppendSession, ExamineSession } from '../../parked/drafts/drafts-imap.js';

/** Every call a fake session received, in order: the method and its arguments. */
export interface Recorded {
  method: string;
  args: unknown[];
}

export const DRAFTS_LIST = [
  { path: 'INBOX', specialUse: '\\Inbox' },
  { path: '[Gmail]/All Mail', specialUse: '\\All' },
  { path: '[Gmail]/Drafts', specialUse: '\\Drafts' },
  { path: '[Gmail]/Sent Mail', specialUse: '\\Sent' },
  { path: 'mug-agents' },
];

/** A fake connection for the WRITER. It records everything and holds the "Drafts folder" in memory. */
/** An EventEmitter, as imapflow is: a test can `emit('error', ...)` the way a dropped socket does. */
export class FakeAppendSession extends EventEmitter implements AppendSession {
  readonly calls: Recorded[] = [];
  readonly stored: { uid: number; raw: string }[] = [];
  private nextUid = 100;
  /** Set to make the next APPENDs throw (cleared by setting it back to undefined). */
  failAppend: (() => Error) | undefined;
  /** Set to make the next APPEND never answer (a hung connection): a test then emits 'error', as imapflow would. */
  hangAppend = false;
  constructor(
    private readonly opts: {
      folders?: typeof DRAFTS_LIST;
      failAppend?: () => Error;
      failConnect?: () => Error;
    } = {},
  ) {
    super();
    this.failAppend = opts.failAppend;
  }
  async connect(): Promise<void> {
    this.calls.push({ method: 'connect', args: [] });
    if (this.opts.failConnect) throw this.opts.failConnect();
  }
  async list() {
    this.calls.push({ method: 'list', args: [] });
    return this.opts.folders ?? DRAFTS_LIST;
  }
  async append(path: string, content: Buffer, flags: string[], idate: Date) {
    this.calls.push({ method: 'append', args: [path, content.toString('utf8'), flags, idate] });
    if (this.failAppend) throw this.failAppend();
    if (this.hangAppend) return await new Promise<never>(() => undefined);
    const uid = this.nextUid++;
    this.stored.push({ uid, raw: content.toString('utf8') });
    return { destination: path, uid, uidValidity: 7n };
  }
  async logout(): Promise<void> {
    this.calls.push({ method: 'logout', args: [] });
  }
  close(): void {
    this.calls.push({ method: 'close', args: [] });
  }
}

/** A fake connection for the READER, looking at the same "Drafts folder" as a writer's fake. */
export class FakeExamineSession extends EventEmitter implements ExamineSession {
  readonly calls: Recorded[] = [];
  mailbox: false | { path: string; uidValidity: bigint; readOnly: boolean } = false;
  constructor(private readonly drafts: { uid: number; raw: string }[]) {
    super();
  }
  async connect(): Promise<void> {
    this.calls.push({ method: 'connect', args: [] });
  }
  async list() {
    this.calls.push({ method: 'list', args: [] });
    return DRAFTS_LIST;
  }
  async getMailboxLock(path: string, options: { readOnly: true }) {
    this.calls.push({ method: 'getMailboxLock', args: [path, options] });
    this.mailbox = { path, uidValidity: 7n, readOnly: options.readOnly };
    return { release: () => undefined };
  }
  async search(query: Record<string, unknown>) {
    this.calls.push({ method: 'search', args: [query] });
    if (typeof query['uid'] === 'string') {
      const uid = Number(query['uid']);
      return this.drafts.some((d) => d.uid === uid) ? [uid] : [];
    }
    const header = query['header'] as Record<string, string> | undefined;
    const id = header?.['message-id'];
    return this.drafts
      .filter((d) => id !== undefined && d.raw.includes(`\r\nMessage-ID: ${id}\r\n`))
      .map((d) => d.uid);
  }
  async logout(): Promise<void> {
    this.calls.push({ method: 'logout', args: [] });
  }
}
