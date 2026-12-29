import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  compareTransports,
  comparisonFailed,
  formatComparison,
} from '../../src/inbox/compare-transports.js';
import { formatPollReport } from '../../src/inbox/format.js';
import { GmailApiError } from '../../src/inbox/gmail-api.http.js';
import { GmailApiClient, RECEIVED_FALLBACK } from '../../src/inbox/gmail-api.client.js';
import type {
  GmailClient,
  GmailFullMessage,
  ListQuery,
  MessageRef,
} from '../../src/inbox/gmail.transport.js';
import { ImapGmailClient } from '../../src/inbox/imap.client.js';
import { FakeGmailApi } from '../support/fake-gmail-api.js';
import { FakeGmail, type FixtureMessage } from '../support/fake-gmail.js';
import { FakeImapSession } from '../support/fake-imap.js';
import { NEUTRAL_ANSWER, buildInboxHarness, type InboxHarness } from '../support/inbox-harness.js';

/** M11 (specs/M11-mail-transports.md): both REAL adapters over one fake mailbox, and the real service above them. */

const LABELS = ['mug-agents', 'mug-maybe'];
const NOW = new Date('2026-11-01T12:00:00.000Z');
const BIG = 1_900_000_000_000_000_000n;

const message = (n: number, over: Partial<FixtureMessage> = {}): FixtureMessage => ({
  id: String(BIG + BigInt(n)),
  threadId: String(BIG + BigInt(n)),
  labels: ['INBOX', 'Label_1'],
  receivedAt: '2026-10-28T09:00:00.000Z',
  from: 'Someone Else <someone@people.invalid>',
  to: 'organiser@mug.invalid',
  subject: `Message ${String(n)}`,
  messageId: `<n${String(n)}@people.invalid>`,
  body: `Body ${String(n)}`,
  attachments: [],
  ...over,
});

/** Mail that exercises every step after the fetch: a quote, an address, HTML only, an invite, a list, a file. */
function mailbox(): FakeGmail {
  const g = FakeGmail.withRealIds();
  g.receive(
    message(1, {
      from: '"Gooseberry, Wendeline" <wendeline@speakers.invalid>',
      subject: 'LISBON - NOV 2026: seating',
      cc: 'A Person <a@people.invalid>, b@people.invalid',
      references: '<x@mug.invalid> <y@mug.invalid>',
      inReplyTo: '<y@mug.invalid>',
      body: 'Yes, it fits 50.\n\nRua das Flores 12\n1200-195 Lisboa\n+351 912 345 678\n\nOn Mon, 19 Oct 2026, MUG Organiser wrote:\n> How many people fit?',
      attachments: [{ filename: 'plan.pdf', mimeType: 'application/pdf', sizeBytes: 1234 }],
    }),
  );
  g.receive(
    message(2, {
      body: '',
      bodyParts: [{ type: 'text/html', content: '<p>Olá, está confirmado.</p><p>Até já</p>' }],
    }),
  );
  g.receive(message(3, { body: 'An invitation', hasCalendarPart: true }));
  g.receive(message(4, { body: 'News', listUnsubscribe: '<https://news.invalid/off>' }));
  g.receive(message(5, { labels: ['SENT', 'Label_1'], body: 'our own reply' }));
  g.receive(message(6, { labels: ['INBOX', 'Label_2'], body: 'CANDIDATE-BODY-MARKER six' }));
  return g;
}

function adapters(g: FakeGmail) {
  const session = new FakeImapSession(g);
  const http = new FakeGmailApi(g);
  const fallback = new Map<string, string>();
  return {
    session,
    http,
    fallback,
    imap: new ImapGmailClient(() => session, LABELS),
    api: new GmailApiClient(http, LABELS, [], (m, f) => {
      if (m === RECEIVED_FALLBACK) fallback.set(f['gmailId'] ?? '', f['used'] ?? '');
    }),
  };
}

/** Everything the run left behind, with random ids numbered by first appearance and the clock taken out. */
async function traceOf(h: InboxHarness): Promise<string> {
  const stored = await h.repos.inbound.findRecent(1000);
  const bodies = await Promise.all(stored.map((m) => h.repos.inbound.getRawBody(m._id)));
  const originals = stored.map((m) => h.repos.inbound.fullBodies.get(m._id) ?? null);
  const all = { limit: 200 };
  const text = JSON.stringify(
    {
      stored,
      bodies,
      originals,
      prompts: h.model.prompts,
      tasks: await h.repos.tasks.findMany(all),
      contacts: await h.repos.contacts.findMany(all),
      speakers: await h.repos.speakers.findMany(all),
      candidates: await h.repos.candidates.findMany(all),
      admitted: await h.repos.admitted.findMany(all),
    },
    (k, v: unknown) =>
      ['createdAt', 'updatedAt', 'structureCheckedAt', 'triagedAt', 'addedAt'].includes(k)
        ? undefined
        : v,
    1,
  );
  const seen = new Map<string, string>();
  return text.replace(/\b[0-9a-f]{24}\b/g, (id) => {
    if (!seen.has(id)) seen.set(id, `id-${String(seen.size)}`);
    return seen.get(id) ?? id;
  });
}

async function runThrough(pick: 'imap' | 'api'): Promise<{ trace: string; report: unknown }> {
  const g = mailbox();
  const h = buildInboxHarness({ gmail: g, client: adapters(g)[pick] });
  const event = await h.repos.events.insert({
    title: 'November meetup',
    phase: 'planning',
    date: '2026-11-04T18:00:00.000Z',
    aliases: ['LISBON - NOV 2026'],
    coHostOrganisationIds: [],
    agenda: [],
  });
  await h.repos.speakers.insert({
    name: 'Wendeline Gooseberry',
    emails: ['wendeline@speakers.invalid'],
    handles: {},
    topics: ['validation'],
    links: {},
    perEvent: [{ eventId: event._id, status: 'invited', updatedAt: '2026-10-01T00:00:00.000Z' }],
  });
  const accepts = { ...(JSON.parse(NEUTRAL_ANSWER) as object), sentiment_decision: 'accepts' };
  h.model.queue = [() => JSON.stringify(accepts)];
  const polled = await h.service.poll({ now: NOW });
  const relinked = await h.service.relink();
  h.gmail.receive(message(7, { body: 'A second poll sees this one' }));
  const again = await h.service.poll({ now: NOW });
  const clock = { elapsedMs: 0 };
  const report = [
    { ...polled, ...clock },
    { ...again, ...clock },
    relinked.considered,
    relinked.moved,
  ];
  return { trace: await traceOf(h), report };
}

/**
 * The fields the transports are KNOWN to give differently (specs/M11): removed here by name, so a new difference
 * fails this test, and asserted to be read by nothing downstream or to change nothing there, below.
 */
const withoutKnownDifferences = (trace: string): unknown =>
  JSON.parse(trace, function (this: { from?: unknown }, k, v: unknown) {
    if (k === 'labelIds') return undefined;
    if (k === 'replyTo' && JSON.stringify(v) === JSON.stringify([this.from])) return undefined;
    return v;
  });

describe('downstream cannot tell which transport delivered a message', () => {
  it('the same mailbox leaves the same record, prompts, tasks, links and contacts', async () => {
    const [imap, api] = await Promise.all([runThrough('imap'), runThrough('api')]);
    expect(withoutKnownDifferences(api.trace)).toEqual(withoutKnownDifferences(imap.trace));
    expect(api.report).toEqual(imap.report);
    // Not vacuous: the mail went all the way through.
    expect(imap.trace).toContain('LISBON - NOV 2026');
    expect(imap.trace).toContain('How many people fit?'); // the quote: cut from the body, kept in the original
    expect(imap.trace).toContain('Olá, está confirmado.');
    expect(imap.trace).toContain('"eventLinkedBy"');
    expect(imap.trace).toMatch(/"tasks": \{\s*"items": \[\s*\{/);
  });

  it('structurally: nothing past the adapters, the config and the cursor store names a transport', () => {
    const files = function* (dir: string): Generator<string> {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) yield* files(path);
        else if (path.endsWith('.ts')) yield path;
      }
    };
    const named = [...files('src'), ...files('scripts')].filter((f) =>
      /MAIL_TRANSPORT|gmail_api|MailTransportName|\.transport\b(?!\.js)/.test(
        readFileSync(f, 'utf8'),
      ),
    );
    expect(named.sort()).toEqual([
      'scripts/inbox.ts', // compare-transports builds both
      'src/config/env.schema.ts',
      'src/domain/inbox.schema.ts', // the cursor's key
      'src/domain/mail-transport.ts',
      'src/inbox/gmail-api.client.ts',
      'src/inbox/gmail.transport.ts',
      'src/inbox/imap.client.ts',
      'src/inbox/inbox.module.ts', // the one place a transport is chosen
      'src/inbox/inbox.service.ts', // the cursor's key, asserted next
      'src/inbox/repositories.ts',
    ]);
    const service = readFileSync('src/inbox/inbox.service.ts', 'utf8');
    const uses = [...service.matchAll(/.*\.transport\b(?!\.js).*/g)].map((m) => m[0].trim());
    expect(uses).toHaveLength(2);
    for (const line of uses) expect(line).toMatch(/cursor/i);
  });

  it('inReplyTo, which can differ, is stored and read by nothing: the only other uses are the headers of a draft', () => {
    const named = readdirSync('src', { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts') && !f.startsWith('inbox/'))
      .filter((f) => /\binReplyTo\b/.test(readFileSync(join('src', f), 'utf8')));
    expect(named.sort()).toEqual([
      'domain/inbox.schema.ts', // where it is declared
      'drafts/drafts.service.ts', // these three: the draft's own header,
      'drafts/mime.ts',
      'drafts/threading.ts', // made of the original's Message-ID, asserted next
    ]);
    const uses = readFileSync('src/drafts/threading.ts', 'utf8').match(/.*\binReplyTo\b.*/g);
    expect(uses?.map((l) => l.trim())).toEqual([
      'inReplyTo?: string;',
      'inReplyTo: source.rfcMessageId,',
    ]);
    const service = readFileSync('src/inbox/inbox.service.ts', 'utf8').match(/.*\binReplyTo\b.*/g);
    expect(service).toHaveLength(1); // the write
  });

  it('labelIds, which differ, are read by nothing after ingestion', () => {
    const readers = ['src/drafts', 'src/tasks', 'src/events', 'src/agents', 'src/telegram'].flatMap(
      (d) =>
        readdirSync(d, { recursive: true, encoding: 'utf8' })
          .filter((f) => f.endsWith('.ts'))
          .filter((f) => readFileSync(join(d, f), 'utf8').includes('labelIds')),
    );
    expect(readers).toEqual([]);
  });
});

describe('compare-transports: field by field, only what is explained accepted, no content printed', () => {
  const options = {
    label: 'mug-agents',
    limit: 100,
    maxChars: 20_000,
    isExcluded: () => Promise.resolve(false),
  };
  const compare = (t: ReturnType<typeof adapters>, api: GmailClient = t.api) =>
    compareTransports(t.imap, api, {
      ...options,
      hasHeader: (ref, name) => t.imap.hasHeader(ref, name),
      receivedFallback: t.fallback,
    });

  it('accepts exactly the explained differences, lists them with the reason, and passes', async () => {
    const r = await compare(adapters(mailbox()));
    expect(r.compared).toBe(7);
    expect(r.skippedSent).toBe(1);
    const accepted = [...r.fields].filter(([, f]) => f.accepted.length > 0).map(([k]) => k);
    expect(accepted.sort()).toEqual(['headers.replyTo', 'labelIds']);
    for (const k of ['bodyText', 'split.text', 'split.full', 'headers.from', 'id', 'threadId'])
      expect(r.fields.get(k)?.differ, k).toEqual([]);
    expect(comparisonFailed(r)).toBe(false);
    const text = formatComparison(r, 'imap', 'gmail_api').join('\n');
    expect(text).not.toContain('DIFFERS');
    expect(text).toMatch(/headers\.replyTo in \d of 7: with no Reply-To header/);
    expect(text).toMatch(/not covered by a passing check/);
    for (const secret of ['Wendeline', 'Rua das Flores', 'invalid', 'LISBON'])
      expect(text).not.toContain(secret);
  });

  /** The comparison with the API's side of one message changed (message 1 has quoted history, message 4 none). */
  async function comparedWith(change: (m: GmailFullMessage) => Partial<GmailFullMessage>, n = 1n) {
    const t = adapters(mailbox());
    const { api } = t;
    const altered: GmailClient = Object.create(api, {
      resolveLabelId: { value: (name: string) => api.resolveLabelId(name) },
      getFull: {
        value: async (ref: MessageRef) => {
          const m = await api.getFull(ref);
          return ref.id === String(BIG + n) ? { ...m, ...change(m) } : m;
        },
      },
    }) as GmailClient;
    return await compare(t, altered);
  }

  const later = (m: GmailFullMessage, s: number): string =>
    new Date(Date.parse(m.receivedAt) + s * 1000).toISOString();
  it.each<[string, boolean, (m: GmailFullMessage) => Partial<GmailFullMessage>]>([
    ['receivedAt 2 s apart', true, (m) => ({ receivedAt: later(m, 2) })],
    ['receivedAt 3 s apart', false, (m) => ({ receivedAt: later(m, -3) })],
    [
      'a decoded attachment size',
      true,
      (m) => ({ attachments: m.attachments.map((a) => ({ ...a, sizeBytes: 900 })) }),
    ],
    [
      'a LARGER attachment size',
      false,
      (m) => ({ attachments: m.attachments.map((a) => ({ ...a, sizeBytes: 9999 })) }),
    ],

    [
      'a word joined: the split differs',
      false,
      (m) => ({ bodyText: m.bodyText.replace('it fits', 'itfits') }),
    ],
    [
      'one of your own labels missing',
      false,
      (m) => ({ labelIds: m.labelIds.filter((l) => l !== 'mug-agents') }),
    ],
    [
      'a Reply-To that is not From',
      false,
      (m) => ({ headers: { ...m.headers, replyTo: 'other@people.invalid' } }),
    ],
    ['a sixth field', false, (m) => ({ headers: { ...m.headers, subject: 'x' } })],
  ])('%s: passes is %s', async (_, passes, change) => {
    expect(comparisonFailed(await comparedWith(change))).toBe(!passes);
  });

  const listHeader = (value: string | undefined) => (m: GmailFullMessage) => {
    const { listUnsubscribe: _was, ...headers } = m.headers;
    return { headers: value === undefined ? headers : { ...headers, listUnsubscribe: value } };
  };
  it('List-Unsubscribe: another spelling passes; present in one alone fails, whichever one', async () => {
    const spelled = await comparedWith(listHeader('<https://news.invalid/decoded>'), 4n);
    expect(spelled.fields.get('headers.listUnsubscribe')?.accepted).toHaveLength(1);
    expect(comparisonFailed(spelled)).toBe(false);
    expect(comparisonFailed(await comparedWith(listHeader(undefined), 4n))).toBe(true); // IMAP alone
    expect(comparisonFailed(await comparedWith(listHeader('<x>'), 2n))).toBe(true); // the API alone
  });

  it('In-Reply-To: passes only where the message has no such header and IMAP took it from References', async () => {
    const run = async (over: Partial<FixtureMessage>) => {
      const g = mailbox();
      g.receive(message(7, { inReplyToFromReferences: true, ...over }));
      const r = await compare(adapters(g));
      return { failed: comparisonFailed(r), row: r.fields.get('headers.inReplyTo') };
    };
    const [x, y] = ['<x@docs.invalid>', '<y@docs.invalid>'];
    const share = await run({ references: x, inReplyTo: x });
    expect(share.failed).toBe(false);
    expect(share.row?.accepted.map((d) => d.id)).toEqual([String(BIG + 7n)]);
    expect((await run({ references: y, inReplyTo: x })).failed).toBe(true); // not from References
    expect((await run({ inReplyTo: x })).failed).toBe(true); // no References at all
    // Message 1 HAS the header, and References holds the same id. An API that lost it, or changed it, is a fault.
    const without = (m: GmailFullMessage) => {
      const { inReplyTo: _was, ...headers } = m.headers;
      return { headers };
    };
    expect(comparisonFailed(await comparedWith(without))).toBe(true);
    const other = (m: GmailFullMessage) => ({ headers: { ...m.headers, inReplyTo: x } });
    expect(comparisonFailed(await comparedWith(other))).toBe(true);
  });

  it("received mail without Google's own header is counted, named and fails, even with the right time", async () => {
    const g = mailbox();
    const at = new Date(message(0).receivedAt).toUTCString();
    g.receive(message(7, { received: [`from a by mx.other.invalid; ${at}`] }));
    g.receive(message(8, { received: [] }));
    g.receive(message(9, { received: [], labels: ['SENT', 'Label_1'] })); // our own: nobody delivered it
    const t = adapters(g);
    const r = await compare(t);
    expect(r.worstReceivedGap).toBe(0);
    expect(comparisonFailed(r)).toBe(true);
    const text = formatComparison(r, 'imap', 'gmail_api').join('\n');
    expect(text).toContain('so timed by something else: 2.');
    expect(text).toContain(`${String(BIG + 7n)}: used another Received header`);
    expect(text).toContain(`${String(BIG + 8n)}: used internalDate`);
    expect(formatComparison(await compare(adapters(mailbox())), 'a', 'b').join('\n')).toContain(
      'so timed by something else: 0.',
    );
    const folder = (await t.api.resolveLabelId('mug-agents')) ?? '';
    const { refs } = await t.api.listMessageRefs({ labelId: folder, limit: 100 });
    const own = refs.find((x) => x.id === String(BIG + 9n));
    if (!own) throw new Error('our own message is in the label');
    await t.api.getMetadata(own);
    expect(t.fallback.has(String(BIG + 9n))).toBe(false);
  });

  it('spaces at a line end pass, unless they reach the original kept beside a split-off quote', async () => {
    const pad = (m: GmailFullMessage) => ({
      bodyText: `${m.bodyText.replace('50.', '50.   ')}  \n`,
    });
    const plain = await comparedWith(pad, 4n);
    expect(comparisonFailed(plain)).toBe(false);
    expect(plain.fields.get('bodyText')?.accepted).toHaveLength(1);
    const quoted = await comparedWith(pad, 1n);
    expect(quoted.fields.get('split.text')?.differ).toEqual([]);
    expect(quoted.fields.get('split.full')?.differ).toHaveLength(1);
    expect(comparisonFailed(quoted)).toBe(true);
  });

  it('a changed body is reported by position, a missing message by id', async () => {
    const r = await comparedWith((m) => ({ bodyText: m.bodyText.replace('fits', 'FITS') }));
    expect(r.fields.get('split.text')?.differ).toEqual([
      { id: String(BIG + 1n), note: expect.stringMatching(/first at \d+$/) as string },
    ]);
  });
});

describe('cursors belong to the adapter; a switch is a restart', () => {
  /** One mailbox and one database, and a service on each transport: MAIL_TRANSPORT changed and restarted. */
  function switchable() {
    const g = mailbox();
    const a = adapters(g);
    const h = buildInboxHarness({ gmail: g, client: a.imap });
    const other = buildInboxHarness({ gmail: g, client: a.api });
    Object.assign(other.service, { deps: { ...depsOf(other), ...h.repos } });
    return { g, a, h, onApi: other, storedIds: async () => ids(h) };
  }
  const depsOf = (h: InboxHarness): object => (h.service as unknown as { deps: object }).deps;
  const ids = async (h: InboxHarness): Promise<string[]> =>
    (await h.repos.inbound.findRecent(1000)).map((m) => m.gmailId);

  it('the first run after a switch is seeded from the newest stored message, not the whole label', async () => {
    const { h, onApi, a, g, storedIds } = switchable();
    await h.service.poll({ now: NOW });
    const before = await storedIds();
    const imapCursor = await h.repos.cursor.get('imap');
    g.receive(message(8, { receivedAt: '2026-10-29T09:00:00.000Z' }));

    const r = await onApi.service.poll({ now: NOW });
    expect(r.seededFrom).toBe('2026-10-27'); // the newest stored was received on the 28th
    expect(r.stored).toEqual([String(BIG + 8n)]);
    expect(onApi.model.calls).toBe(1); // the new message; nothing stored before is triaged again
    const listed = a.http.requests.filter((q) => q.path === '/messages');
    expect(listed[0]?.query['q']).toBe(`after:${String(Date.UTC(2026, 9, 27) / 1000)}`);
    expect((await storedIds()).length).toBe(before.length + 1);
    // IMAP's cursor was not touched, and the API has its own.
    expect(await h.repos.cursor.get('imap')).toEqual(imapCursor);
    expect((await h.repos.cursor.get('gmail_api'))?.folders).toEqual([
      { folder: 'mug-agents', historyId: g.historyId() },
    ]);
  });

  it('a stored message dated in the future does not move the start: the newest of the rest does', async () => {
    const { h, onApi, g } = switchable();
    await h.service.poll({ now: NOW });
    g.receive(message(8, { receivedAt: '2031-01-01T00:00:00.000Z' }));
    await h.service.poll({ now: NOW }); // stored over IMAP with that date
    g.receive(message(9, { receivedAt: '2026-10-29T09:00:00.000Z' }));
    const r = await onApi.service.poll({ now: NOW });
    expect(r.seededFrom).toBe('2026-10-27'); // not 2030-12-31, and not the day before NOW either
    expect(r.stored).toEqual([String(BIG + 9n)]);
  });

  it('the second run is by history: an old message labelled today is picked up, whatever its date', async () => {
    const { h, onApi, g } = switchable();
    await h.service.poll({ now: NOW });
    await onApi.service.poll({ now: NOW });
    g.receive(message(9, { labels: ['INBOX'], receivedAt: '2014-01-01T00:00:00.000Z' }));
    g.applyLabel(String(BIG + 9n), 'mug-agents');
    const r = await onApi.service.poll({ now: NOW });
    expect(r.seededFrom).toBeUndefined();
    expect(r.stored).toEqual([String(BIG + 9n)]);
  });

  it('switching back resumes IMAP from its own cursor, and stores nothing twice', async () => {
    const { h, onApi, g, storedIds } = switchable();
    await h.service.poll({ now: NOW });
    g.receive(message(8, { receivedAt: '2026-10-29T09:00:00.000Z' }));
    await onApi.service.poll({ now: NOW });
    const calls = h.model.calls;
    const r = await h.service.poll({ now: NOW });
    expect(r.seededFrom).toBeUndefined();
    expect(r).toMatchObject({ stored: [], alreadyStored: 1 });
    expect(h.model.calls).toBe(calls);
    const all = await storedIds();
    expect(new Set(all).size).toBe(all.length);
  });

  it('THE COST: re-reading the whole label through the other transport calls no model for stored mail', async () => {
    const { h, onApi } = switchable();
    await h.service.poll({ now: NOW });
    const r = await onApi.service.poll({ now: NOW, since: '2000-01-01' });
    expect(r.stored).toEqual([]);
    expect(r.alreadyStored).toBe((await ids(h)).length);
    expect(onApi.model.calls).toBe(0);
  });

  it('a seeded IMAP cursor passes the older mail it did not list, so the next poll does not read it all', async () => {
    const g = mailbox();
    const { imap } = adapters(g);
    await imap.resolveLabelId('mug-agents');
    const seeded = await imap.listMessageRefs({
      labelId: 'mug-agents',
      since: '2026-10-30',
      limit: 200,
    });
    expect(seeded.refs).toEqual([]);
    expect(seeded.cursor).toMatchObject({ lastUid: g.highestUid('mug-agents') });
  });

  it('with nothing stored there is nothing to seed from: the first poll is the bounded backfill', async () => {
    const g = mailbox();
    const h = buildInboxHarness({ gmail: g, client: adapters(g).api });
    const r = await h.service.poll({ now: NOW });
    expect(r.seededFrom).toBeUndefined();
    expect(r.stored).toHaveLength(7);
  });

  it('a renamed label is not a switch: the new folder is swept from the start', async () => {
    const g = mailbox();
    const h = buildInboxHarness({ gmail: g, client: adapters(g).imap });
    await h.service.poll({ now: NOW });
    const doc = await h.repos.cursor.get('imap');
    await h.repos.cursor.updateWithRetry(doc?._id ?? '', () => ({ folders: [] }));
    expect((await h.service.poll({ now: NOW })).seededFrom).toBeUndefined();
  });
});

describe('the API adapter: listing', () => {
  async function api(g: FakeGmail) {
    const { http, api: client } = adapters(g);
    await client.resolveLabelId('mug-agents');
    return { http, client };
  }
  const all = { labelId: 'mug-agents', limit: 200 };

  it('expired history lists the label again from the start, and says so', async () => {
    const { http, client } = await api(mailbox());
    const first = await client.listMessageRefs(all);
    http.historyExpired = true;
    const r = await client.listMessageRefs({ ...all, cursor: first.cursor });
    expect(r.reset).toMatch(/no longer keeps its history/);
    expect(r.refs).toEqual(first.refs);
  });

  it('an unfinished listing carries on where it stopped, oldest first, and then becomes history', async () => {
    const { http, client } = await api(mailbox());
    http.pageSize = 2; // Google's own pages, too
    const whole = (await client.listMessageRefs(all)).refs.map((r) => r.id);
    const seen: string[] = [];
    let cursor: Awaited<ReturnType<typeof client.listMessageRefs>>['cursor'] | undefined;
    for (let more = true; more;) {
      const r = await client.listMessageRefs({ ...all, limit: 3, cursor });
      expect(r.reset).toBeUndefined();
      seen.push(...r.refs.map((x) => x.id));
      ({ cursor, hasMore: more } = r);
    }
    expect(seen).toEqual(whole);
    expect(seen).toEqual([...seen].sort());
    expect(cursor).not.toHaveProperty('listing');
  });

  it('a message unlabelled or deleted since it entered the history is dropped, and the poll goes on', async () => {
    const g = mailbox();
    const h = buildInboxHarness({ gmail: g, client: adapters(g).api });
    await h.service.poll({ now: NOW });
    for (const n of [20, 21, 22]) g.receive(message(n));
    g.removeLabel(String(BIG + 20n), 'mug-agents');
    g.deleteMessage(String(BIG + 21n));
    const r = await h.service.poll({ now: NOW });
    expect(r).toMatchObject({ stored: [String(BIG + 22n)], dropped: 2 });
  });
});

describe("the received time is Google's, never the sender's", () => {
  it.each(['2031-01-01T00:00:00.000Z', '2019-01-01T00:00:00.000Z'])(
    'a Date header of %s moves nothing, on either transport',
    async (dateHeader) => {
      const g = FakeGmail.empty();
      g.receive(message(30, { dateHeader }));
      for (const pick of ['imap', 'api'] as const) {
        const client = adapters(g)[pick];
        await client.resolveLabelId('mug-agents');
        const ref = (await client.listMessageRefs({ labelId: 'mug-agents', limit: 1 })).refs[0];
        if (!ref) throw new Error('no ref');
        for (const m of [await client.getMetadata(ref), await client.getFull(ref)]) {
          expect(m.receivedAt, pick).toBe('2026-10-28T09:00:00.000Z');
          expect(m.headers.date, pick).toBe(dateHeader);
        }
      }
    },
  );
});

describe('a poll that fails keeps what it stored, and the next one starts behind it', () => {
  const COUNT = 8;
  const nth = (n: number): string => String(BIG + BigInt(n));

  /** `COUNT` new messages. The connection drops at the body of the `failAt`th; every body asked for is recorded. */
  function broken(pick: 'imap' | 'api', failAt: number, pageSize = 3, dates?: string[]) {
    const g = FakeGmail.empty();
    const real = adapters(g)[pick];
    const state = {
      failAt,
      bodies: [] as string[],
      envelopes: [] as string[],
      from: [] as unknown[],
    };
    const client: GmailClient = Object.create(real, {
      resolveLabelId: { value: (name: string) => real.resolveLabelId(name) },
      listMessageRefs: {
        value: (q: ListQuery) => {
          if (q.labelId === 'mug-agents') state.from.push(q.cursor);
          return real.listMessageRefs(q);
        },
      },
      getMetadata: {
        value: (ref: MessageRef) => {
          state.envelopes.push(ref.id);
          return real.getMetadata(ref);
        },
      },
      getFull: {
        value: (ref: MessageRef) => {
          if (ref.id === nth(state.failAt)) return Promise.reject(new Error('connection dropped'));
          state.bodies.push(ref.id);
          return real.getFull(ref);
        },
      },
    }) as GmailClient;
    const h = buildInboxHarness({ gmail: g, client, config: { sweepPageSize: pageSize } });
    const fill = (): void => {
      for (let n = 1; n <= COUNT; n++)
        g.receive(message(n, dates?.[n - 1] ? { receivedAt: dates[n - 1] ?? '' } : {}));
    };
    const stored = async () => (await h.repos.inbound.findRecent(100)).map((m) => m.gmailId);
    const retry = async () => {
      Object.assign(state, { failAt: 0, bodies: [], envelopes: [], from: [] });
      return await h.service.poll({ now: NOW });
    };
    return { g, h, state, fill, stored, retry };
  }
  const range = (a: number, b: number): string[] =>
    Array.from({ length: b - a + 1 }, (_, i) => nth(a + i));

  it.each(['imap', 'api'] as const)('%s: dropped at the 5th of 8', async (pick) => {
    const t = broken(pick, 5);
    t.fill();
    await expect(t.h.service.poll({ now: NOW })).rejects.toThrow('connection dropped');
    expect(await t.stored()).toEqual(range(1, 4));

    const r = await t.retry();
    // It lists from behind the finished page, and reads neither envelope nor body of anything stored.
    expect(t.state.from[0]).toMatchObject(
      pick === 'imap' ? { lastUid: 3 } : { listing: { afterId: nth(3) } },
    );
    expect(t.state.envelopes).toEqual(range(5, 8));
    expect(t.state.bodies).toEqual(range(5, 8));
    expect(r).toMatchObject({ stored: range(5, 8), alreadyStored: 1 });
    expect(await t.stored()).toEqual(range(1, 8));
  });

  it('api, by history (one unpaged batch): the same', async () => {
    const t = broken('api', 5);
    await t.h.service.poll({ now: NOW }); // an empty label: the cursor is a history id from here on
    t.fill();
    await expect(t.h.service.poll({ now: NOW })).rejects.toThrow('connection dropped');
    expect(await t.stored()).toEqual(range(1, 4));
    expect(await t.retry()).toMatchObject({ stored: range(5, 8), alreadyStored: 4 });
    expect(t.state.envelopes).toEqual(range(5, 8));
  });

  it.each(['imap', 'api'] as const)(
    '%s: a first run that failed starts where it first started, not at the newest it stored',
    async (pick) => {
      // The 1st is the newest by date: seeding from it would skip the rest without a word.
      const dates = [
        '2026-10-31T09:00:00.000Z',
        ...Array<string>(7).fill('2026-10-20T09:00:00.000Z'),
      ];
      const t = broken(pick, 2, 200, dates);
      t.fill();
      await expect(t.h.service.poll({ now: NOW })).rejects.toThrow('connection dropped');
      expect(await t.stored()).toEqual(range(1, 1));
      const r = await t.retry();
      expect(r.seededFrom).toBeUndefined();
      expect(await t.stored()).toEqual(range(1, 8));
    },
  );
});

describe('expired history (the Mac was off longer than Google keeps it): the poll recovers and misses nothing', () => {
  const at = (n: number): string => String(BIG + BigInt(n));
  /** Polled once, then away: mail arrives, old mail is labelled, mail goes, and the history id expires. */
  async function away(failAt?: string) {
    const g = mailbox();
    const a = adapters(g);
    // Received years ago, in the mailbox but not labelled when the last poll ran.
    g.receive(message(30, { labels: ['INBOX'], receivedAt: '2019-01-01T00:00:00.000Z' }));
    const state = { failAt, bodies: [] as string[] };
    const client: GmailClient = Object.create(a.api, {
      resolveLabelId: { value: (name: string) => a.api.resolveLabelId(name) },
      getFull: {
        value: (ref: MessageRef) => {
          if (ref.id === state.failAt) return Promise.reject(new Error('connection dropped'));
          state.bodies.push(ref.id);
          return a.api.getFull(ref);
        },
      },
    }) as GmailClient;
    const h = buildInboxHarness({ gmail: g, client, config: { sweepPageSize: 3 } });
    await h.service.poll({ now: NOW });
    const before = await h.repos.inbound.findRecent(100);
    const startedFrom = (await h.repos.cursor.get('gmail_api'))?.folders?.[0];
    g.receive(message(20, { receivedAt: '2026-11-05T09:00:00.000Z' }));
    g.applyLabel(at(30), 'mug-agents');
    g.receive(message(21, { receivedAt: '2026-11-09T09:00:00.000Z' }));
    g.receive(message(22));
    g.deleteMessage(at(22));
    a.http.keepsHistoryFrom = BigInt(g.historyId());
    a.http.requests.length = 0;
    state.bodies = [];
    h.logs.length = 0;
    const calls = h.model.calls;
    return { g, h, state, before, startedFrom, http: a.http, calls };
  }
  const BACK = new Date('2026-11-12T12:00:00.000Z');
  const RESYNC = /^RESYNC, not a normal poll: Gmail no longer keeps its history/m;
  const textOf = (r: Parameters<typeof formatPollReport>[0]): string =>
    formatPollReport(r, { dryRun: false, label: 'x' }).join('\n');

  it('stores what the gap brought, mail from 2019 labelled in it included, and reads nothing twice', async () => {
    const t = await away();
    expect(t.startedFrom).toHaveProperty('historyId');
    const r = await t.h.service.poll({ now: BACK });
    expect([...r.stored].sort()).toEqual([at(20), at(21), at(30)]);
    expect([...t.state.bodies].sort()).toEqual([at(20), at(21), at(30)]);
    expect(r.alreadyStored).toBe(t.before.length);
    expect(t.h.model.calls).toBe(t.calls + 3);
    // Every message in the label that is not our own is stored, once.
    const inLabel = t.g
      .snapshot()
      .messages.filter((m) => m.labels.includes('Label_1') && !m.labels.includes('SENT'));
    const stored = (await t.h.repos.inbound.findRecent(100)).map((m) => m.gmailId);
    expect(stored.sort()).toEqual(inLabel.map((m) => m.id).sort());

    expect(textOf(r)).toMatch(RESYNC);
    expect(t.h.logs[0]).toMatch(/^RESYNC: the whole label is listed again .*HTTP 404/);
    expect(textOf(r)).toContain(
      `${String(t.before.length)} already stored and not read again, 3 new.`,
    );
    // The new history id was taken before the listing, and the next poll is an ordinary one from it.
    t.g.receive(message(23));
    const next = await t.h.service.poll({ now: BACK });
    expect(next).toMatchObject({ stored: [at(23)], alreadyStored: 0 });
    expect(next.cursorReset).toBeUndefined();
    expect(textOf(next)).not.toContain('RESYNC');
  });

  it('interrupted halfway: the poll that finishes it misses nothing, and still says it is a resync', async () => {
    const t = await away(at(21));
    await expect(t.h.service.poll({ now: BACK })).rejects.toThrow('connection dropped');
    expect(t.h.logs[0]).toMatch(/^RESYNC/); // said even though the poll failed
    const cursor = (await t.h.repos.cursor.get('gmail_api'))?.folders?.[0];
    expect(cursor).toHaveProperty('listing.resync');
    t.state.failAt = undefined;
    const r = await t.h.service.poll({ now: BACK });
    expect(textOf(r)).toMatch(RESYNC);
    const stored = (await t.h.repos.inbound.findRecent(100)).map((m) => m.gmailId);
    for (const n of [20, 21, 30]) expect(stored.filter((id) => id === at(n))).toHaveLength(1);
    expect((await t.h.service.poll({ now: BACK })).cursorReset).toBeUndefined();
  });

  it('a refusal that is not a 404 is not taken for expiry: the poll fails and the cursor stays', async () => {
    const t = await away();
    const get = t.http.get.bind(t.http);
    t.http.get = (path, query) =>
      path === '/history' ? Promise.reject(new GmailApiError(403, 'HTTP 403')) : get(path, query);
    await expect(t.h.service.poll({ now: BACK })).rejects.toThrow('403');
    expect((await t.h.repos.cursor.get('gmail_api'))?.folders?.[0]).toEqual(t.startedFrom);
  });
});

describe('the API adapter: access (the label rule IMAP gets from folders)', () => {
  it('a poll asks for no private message, and no byte of a candidate body crosses the wire', async () => {
    const g = mailbox();
    const { http, api } = adapters(g);
    const h = buildInboxHarness({ gmail: g, client: api });
    await h.service.poll({ now: NOW });
    const wire = http.requests.map((r) => r.answer).join('\n');
    const markers = ['PRIVATE-MARKER', 'CANDIDATE-BODY-MARKER'];
    for (const marker of markers) {
      expect(wire).not.toContain(marker);
      const encoded = Buffer.from(marker).toString('base64url').slice(0, 12);
      expect(wire).not.toContain(encoded);
    }
    expect(wire).not.toContain('"snippet"');
    for (const r of http.requests.filter((q) => q.path === '/messages'))
      expect(['Label_1', 'Label_2']).toContain(r.query['labelIds']);
    expect(http.requests.some((r) => r.path.includes('/attachments/'))).toBe(false);
  });

  it('a message that lost its label is refused before its body is asked for', async () => {
    const g = mailbox();
    const { http, api } = adapters(g);
    await api.resolveLabelId('mug-agents');
    const ref = (await api.listMessageRefs({ labelId: 'mug-agents', limit: 1 })).refs[0];
    if (!ref) throw new Error('no ref');
    g.removeLabel(ref.id, 'mug-agents');
    http.requests.length = 0;
    await expect(api.getFull(ref)).rejects.toThrow(/is gone from "mug-agents"/);
    expect(http.requests.map((r) => r.query['format'])).toEqual(['minimal']);
  });

  it('refuses any label it was not configured with, and one that was never resolved', async () => {
    const { http, api } = adapters(mailbox());
    await expect(api.resolveLabelId('INBOX')).rejects.toThrow(/not a configured label/);
    const inbox = new GmailApiClient(http, ['INBOX']); // a config that slipped past boot validation
    await expect(inbox.resolveLabelId('INBOX')).rejects.toThrow(/system folder/);
    await expect(api.listMessageRefs({ labelId: 'mug-agents', limit: 1 })).rejects.toThrow(
      /not one of the configured labels/,
    );
    expect(http.requests).toEqual([]);
  });

  it('getStructure reads headers and the part tree, with no part data', async () => {
    const { http, api } = adapters(mailbox());
    await api.resolveLabelId('mug-agents');
    const { refs } = await api.listMessageRefs({ labelId: 'mug-agents', limit: 200 });
    const invite = refs.find((r) => r.id === String(BIG + 3n));
    if (!invite) throw new Error('no ref');
    expect(await api.getStructure(invite)).toEqual({ id: invite.id, hasCalendarPart: true });
    expect(http.requests.at(-1)?.answer).not.toContain('"data"');
  });
});
