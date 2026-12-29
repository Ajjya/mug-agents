import { GmailApiError, type GmailHttp, type Query } from '../../src/inbox/gmail-api.http.js';
import type { FakeGmail, FixtureMessage } from './fake-gmail.js';
import { mimeParts } from './fake-imap.js';

const hex = (decimal: string): string => BigInt(decimal).toString(16);
const b64 = (s: string): string => Buffer.from(s).toString('base64url');
const one = (v: string | readonly string[] | undefined): string | undefined =>
  typeof v === 'string' ? v : v?.[0];

/** As on real mail: an internal hand-over 14 s later on top, Google's own server next, then what the sender wrote. */
const receivedHeaders = (at: number): [string, string][] =>
  [
    `by 2002:a05:7119:0:b0:1:2:3 with SMTP id x1; ${new Date(at + 14_000).toUTCString()}`,
    `from mail.invalid (mail.invalid. [192.0.2.1])\r\n        by mx.google.com with ESMTPS id x2;\r\n        ${new Date(at).toUTCString()} (UTC)`,
    `from forged by mx.google.com; ${new Date(0).toUTCString()}`,
  ].map((v) => ['Received', v]);

/**
 * The Gmail API served from the same FakeGmail mailbox as FakeImapSession, so the REAL adapter runs and a test counts
 * what crossed the wire. It does what Google documents: hex ids, label ids (not names), newest first, a snippet in the
 * metadata format unless the field mask leaves it out, 404 for history it no longer keeps. Header values and text are
 * given already decoded, which Google does NOT document: only `inbox compare-transports` on real mail settles that.
 */
export class FakeGmailApi implements GmailHttp {
  readonly requests: { path: string; query: Query; answer: string }[] = [];
  historyExpired = false;
  /** History ids below this are no longer kept, as after a week without a poll; newer ones are. */
  keepsHistoryFrom = 0n;
  pageSize = 500;

  constructor(private readonly gmail: FakeGmail) {}

  get(path: string, query: Query = {}): Promise<unknown> {
    try {
      const answer = this.answer(path, query);
      this.requests.push({ path, query, answer: JSON.stringify(answer) });
      return Promise.resolve(answer);
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private answer(path: string, query: Query): unknown {
    if (path === '/labels') {
      const system = ['INBOX', 'SENT', 'DRAFT', 'UNREAD'].map((id) => ({ id, name: id }));
      return { labels: [...system, ...this.gmail.labels] };
    }
    if (path === '/profile') return { historyId: this.gmail.historyId() };
    const label = one(query['labelIds']) ?? one(query['labelId']);
    if (path === '/messages') {
      const after = Number(/^after:(\d+)$/.exec(one(query['q']) ?? '')?.[1] ?? 0) * 1000;
      const all = this.gmail
        .snapshot()
        .messages.filter((m) => m.labels.includes(label ?? '') && !m.labels.includes('TRASH'))
        .filter((m) => Date.parse(m.receivedAt) >= after)
        .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
      const from = Number(one(query['pageToken']) ?? 0);
      const next = from + this.pageSize;
      return {
        messages: all.slice(from, next).map((m) => ({ id: hex(m.id), threadId: hex(m.threadId) })),
        ...(next < all.length ? { nextPageToken: String(next) } : {}),
      };
    }
    if (path === '/history') {
      if (this.historyExpired || BigInt(one(query['startHistoryId']) ?? 0) < this.keepsHistoryFrom)
        throw new GmailApiError(404, 'HTTP 404: not found');
      const events = this.gmail.historySince(one(query['startHistoryId']) ?? '');
      return {
        history: events
          .filter((e) => e.label === label)
          .map((e) => ({
            id: e.id,
            labelsAdded: [{ message: { id: hex(e.messageId), threadId: hex(e.threadId) } }],
          })),
        historyId: this.gmail.historyId(),
      };
    }
    const id = /^\/messages\/([0-9a-f]+)$/.exec(path)?.[1];
    const m = this.gmail.snapshot().messages.find((x) => id !== undefined && hex(x.id) === id);
    if (!m) throw new GmailApiError(404, 'HTTP 404: not found');
    return this.message(m, one(query['format']), one(query['fields']) ?? '*');
  }

  private message(m: FixtureMessage, format: string | undefined, fields: string): unknown {
    const headers = [
      ['From', m.from],
      ['To', m.to],
      ['Cc', m.cc],
      ['Reply-To', m.replyTo],
      ['Subject', m.subject],
      ...(m.received?.map((v) => ['Received', v]) ??
        (m.labels.includes('SENT') ? [] : receivedHeaders(Date.parse(m.receivedAt)))),
      ['Date', new Date(m.dateHeader ?? m.receivedAt).toUTCString()],
      ['Message-ID', m.messageId],
      ['In-Reply-To', m.inReplyToFromReferences ? undefined : m.inReplyTo],
      ['References', m.references],
      ['List-Unsubscribe', m.listUnsubscribe],
    ].flatMap(([name, value]) => (value ? [{ name, value }] : []));
    const withData = !fields.includes('body(size)');
    const parts = mimeParts(m).map((p, i) => ({
      partId: String(i),
      mimeType: p.type,
      filename: p.filename ?? '',
      headers: [
        { name: 'Content-Type', value: `${p.type}; charset="UTF-8"` },
        ...(p.filename
          ? [{ name: 'Content-Disposition', value: `attachment; filename="${p.filename}"` }]
          : []),
      ],
      body:
        p.content === undefined
          ? { size: p.size, attachmentId: 'never-asked-for' }
          : { size: p.content.length, ...(withData ? { data: b64(p.content) } : {}) },
    }));
    const only = parts[0];
    const payload =
      format === 'metadata'
        ? { headers }
        : parts.length === 1 && only
          ? { ...only, headers: [...headers, ...only.headers] }
          : { mimeType: 'multipart/mixed', headers, body: { size: 0 }, parts };
    return {
      id: hex(m.id),
      threadId: hex(m.threadId),
      labelIds: [...m.labels, 'UNREAD'],
      internalDate: String(Date.parse(m.dateHeader ?? m.receivedAt)), // as observed, not as documented
      ...(fields === '*' ? { snippet: m.body.slice(0, 100) } : {}),
      ...(format === 'minimal' ? {} : { payload }),
    };
  }
}
