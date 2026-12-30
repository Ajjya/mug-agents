import libmime from 'libmime';
import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  APPEND_TIMEOUT_MS,
  DRAFTS_FOLDER,
  ImapDraftsReader,
  ImapDraftsWriter,
  type AppendSession,
  type DraftsWriter,
} from '../../parked/drafts/drafts-imap.js';
import {
  DraftsService,
  RecipientRefusedError,
  STALE_CLAIM_MS,
  generatedMessageId,
  refusedRecipientKey,
} from '../../parked/drafts/drafts.service.js';
import {
  eligibility,
  isReservedAddress,
  recipientRefusal,
} from '../../parked/drafts/eligibility.js';
import type { Message, MessageInput } from '../../src/domain/message.schema.js';
import { messageIdempotencyKey } from '../../src/domain/message.schema.js';
import { DRAFTS_LIST, FakeAppendSession, FakeExamineSession } from '../support/drafts-fakes.js';
import { messageInput, speakerInput } from '../support/fixtures.js';
import { inboundInput } from '../support/inbox-fixtures.js';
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
 * Spec 10. Nothing here talks to Gmail: the IMAP sessions are fakes that record every call.
 * Speaker addresses are on ordinary-looking domains, because a reserved test domain (.invalid, ...) is
 * not eligible by design.
 */

const EVENT = 'e'.repeat(24);
const FROM = { name: 'MUG Organiser', address: 'organiser@mug-lisbon.pt' };

interface World {
  messages: InMemoryMessagesRepository;
  speakers: InMemorySpeakersRepository;
  inbound: InMemoryInboundMessagesRepository;
  contacts: InMemoryContactsRepository;
  tasks: InMemoryTasksRepository;
  session: FakeAppendSession;
  sessions: FakeAppendSession[];
  readers: FakeExamineSession[];
  service: (now?: () => Date) => DraftsService;
}

function world(sessionOpts: ConstructorParameters<typeof FakeAppendSession>[0] = {}): World {
  const messages = new InMemoryMessagesRepository();
  const speakers = new InMemorySpeakersRepository(FIXTURE_WRITES);
  const inbound = new InMemoryInboundMessagesRepository();
  const contacts = new InMemoryContactsRepository();
  const tasks = new InMemoryTasksRepository();
  const sessions: FakeAppendSession[] = [];
  const readers: FakeExamineSession[] = [];
  const session = new FakeAppendSession(sessionOpts);
  const w: World = {
    messages,
    speakers,
    inbound,
    contacts,
    tasks,
    session,
    sessions,
    readers,
    service: (now) =>
      new DraftsService({
        messages,
        speakers,
        inbound,
        contacts,
        tasks,
        writer: () => {
          sessions.push(session);
          return new ImapDraftsWriter(() => session);
        },
        reader: () =>
          new ImapDraftsReader(() => {
            const r = new FakeExamineSession(session.stored);
            readers.push(r);
            return r;
          }),
        from: FROM,
        timeZone: 'Europe/Lisbon',
        ...(now ? { now } : {}),
      }),
  };
  return w;
}

async function addSpeaker(w: World, over: Parameters<typeof speakerInput>[0] = {}) {
  return await w.speakers.insert(
    speakerInput({
      name: 'Wendeline Gooseberry',
      emails: ['wendeline@teapot-analytics.pt'],
      ...over,
    }),
  );
}

async function addMessage(
  w: World,
  speakerId: string,
  over: Partial<MessageInput> = {},
): Promise<Message> {
  const kind = over.kind ?? 'chase_abstract';
  const round = over.round ?? 1;
  return await w.messages.insert(
    messageInput({
      eventId: EVENT,
      speakerId,
      kind,
      round,
      subject: 'Your abstract for the Winter Meetup',
      body: 'Hi Wendeline,\n\ncould you send your abstract by Friday?\n\nThanks',
      idempotencyKey: messageIdempotencyKey(EVENT, speakerId, kind, round),
      ...over,
    }),
  );
}

const appends = (s: FakeAppendSession) => s.calls.filter((c) => c.method === 'append');

describe('push: APPEND once per message, to [Gmail]/Drafts and nowhere else', () => {
  let w: World;
  beforeEach(() => {
    w = world();
  });

  it('appends each eligible message exactly once; a second run appends nothing and says so', async () => {
    const sp = await addSpeaker(w);
    const a = await addMessage(w, sp._id);
    const b = await addMessage(w, sp._id, { kind: 'chase_bio', status: 'approved' });
    const first = await w.service().push({ write: true });
    expect(first.outcomes.map((o) => [o.messageId, o.result])).toEqual([
      [a._id, 'appended'],
      [b._id, 'appended'],
    ]);
    expect(appends(w.session)).toHaveLength(2);
    expect(appends(w.session).map((c) => c.args[0])).toEqual([DRAFTS_FOLDER, DRAFTS_FOLDER]);
    expect(DRAFTS_FOLDER).toBe('[Gmail]/Drafts');
    expect(appends(w.session).map((c) => c.args[2])).toEqual([['\\Draft'], ['\\Draft']]);

    const stored = await w.messages.findById(a._id);
    expect(stored).toMatchObject({
      rfcMessageIdGenerated: generatedMessageId(a._id, FROM),
      gmailDraftUid: 100,
      gmailDraftUidValidity: '7',
    });
    expect(stored?.appendedAt).toBeDefined();
    // What was written is unchanged.
    expect(stored).toMatchObject({ subject: a.subject, body: a.body, status: 'draft' });

    const second = await w.service().push({ write: true });
    expect(second.outcomes).toEqual([]);
    expect(second.remaining).toBe(0);
    expect(appends(w.session)).toHaveLength(2);
  });

  it('--limit bounds the run, and the rest wait', async () => {
    const sp = await addSpeaker(w);
    await addMessage(w, sp._id);
    await addMessage(w, sp._id, { kind: 'chase_bio' });
    const r = await w.service().push({ write: true, limit: 1 });
    expect(r.outcomes).toHaveLength(1);
    expect(r.remaining).toBe(1);
    expect(appends(w.session)).toHaveLength(1);
  });

  it('a dry run writes nothing anywhere and prints parseable MIME', async () => {
    const sp = await addSpeaker(w);
    const m = await addMessage(w, sp._id);
    const r = await w.service().push({ write: false });
    expect(w.sessions).toHaveLength(0); // no connection was even built
    expect((await w.messages.findById(m._id))?.rfcMessageIdGenerated).toBeUndefined();
    const o = r.outcomes[0];
    expect(o?.result).toBe('would_append');
    const mime = o?.result === 'would_append' ? o.prepared.mime : '';
    const head = libmime.decodeHeaders(mime.slice(0, mime.indexOf('\r\n\r\n'))) as Record<
      string,
      string[]
    >;
    expect(head['to']?.[0]).toBe('"Wendeline Gooseberry" <wendeline@teapot-analytics.pt>');
    expect(head['from']?.[0]).toBe('"MUG Organiser" <organiser@mug-lisbon.pt>');
    expect(libmime.decodeWords(head['subject']?.[0] ?? '')).toBe(m.subject);
    expect(head['message-id']).toEqual([generatedMessageId(m._id, FROM)]);
    expect(head['in-reply-to']).toBeUndefined();
  });
});

describe('no read-write access, ever (spec 4.1, 4.2)', () => {
  it('a push issues connect, LIST, APPEND and LOGOUT only, and never names INBOX or All Mail', async () => {
    const w = world();
    const sp = await addSpeaker(w);
    await addMessage(w, sp._id);
    const service = w.service();
    await service.push({ write: true });
    await service.close();
    expect(w.session.calls.map((c) => c.method)).toEqual(['connect', 'list', 'append', 'logout']);
    const named = JSON.stringify(w.session.calls.map((c) => c.args.slice(0, 1)));
    expect(named).not.toMatch(/INBOX|All Mail/i);
  });

  it('the write client has no method to select, store, expunge or delete, and neither does its session', () => {
    expectTypeOf<keyof DraftsWriter>().toEqualTypeOf<'appendDraft' | 'close'>();
    // `on` is imapflow's EventEmitter, for its 'error' event only (see SessionErrors): it sends nothing.
    expectTypeOf<keyof AppendSession>().toEqualTypeOf<
      'connect' | 'list' | 'append' | 'logout' | 'close' | 'on'
    >();
    const writer = new ImapDraftsWriter(() => new FakeAppendSession());
    for (const m of [
      'select',
      'mailboxOpen',
      'getMailboxLock',
      'store',
      'expunge',
      'messageDelete',
    ]) {
      expect(m in writer).toBe(false);
    }
  });

  it('refuses to write when the Drafts folder is missing or not flagged \\Drafts', async () => {
    for (const folders of [
      DRAFTS_LIST.filter((f) => f.path !== '[Gmail]/Drafts'),
      DRAFTS_LIST.map((f) => (f.path === '[Gmail]/Drafts' ? { path: f.path } : f)),
    ]) {
      const s = new FakeAppendSession({ folders });
      const writer = new ImapDraftsWriter(() => s);
      await expect(writer.appendDraft(Buffer.from('x'))).rejects.toThrow(/Drafts/);
      expect(s.calls.map((c) => c.method)).not.toContain('append');
    }
  });

  it('status opens Drafts read-only (EXAMINE) and only Drafts', async () => {
    const w = world();
    const sp = await addSpeaker(w);
    await addMessage(w, sp._id);
    const service = w.service();
    await service.push({ write: true });
    await service.status();
    const locks = w.readers.flatMap((r) => r.calls.filter((c) => c.method === 'getMailboxLock'));
    expect(locks.map((c) => c.args)).toEqual([[DRAFTS_FOLDER, { readOnly: true }]]);
    expect(JSON.stringify(w.readers.map((r) => r.calls))).not.toMatch(/INBOX|All Mail/i);
  });
});

describe('eligibility (spec 5)', () => {
  it('a manual:linkedin message is never appended and is not an error', async () => {
    const w = world();
    const li = await addSpeaker(w, {
      emails: [],
      handles: { linkedin: 'https://linkedin.com/in/w' },
    });
    const m = await addMessage(w, li._id, { channel: 'linkedin' });
    const pending = await w.service().pending();
    expect(pending.eligible).toEqual([]);
    expect(pending.notEligible.map((n) => [n.message._id, n.why])).toEqual([
      [m._id, 'drafted for manual:linkedin: you send it by hand, and a task says so'],
    ]);
    const r = await w.service().push({ write: true });
    expect(r.outcomes).toEqual([]);
    expect(w.sessions).toHaveLength(0);
    expect(appends(w.session)).toHaveLength(0);
  });

  it('every reason a message is not eligible, shown rather than silently absent', () => {
    const sp = { name: 'W', emails: ['w@teapot-analytics.pt'], handles: {} };
    const ok = { status: 'draft', channel: 'email', body: 'Hi' } as const;
    expect(eligibility(ok, sp)).toEqual({
      eligible: true,
      to: { name: 'W', address: 'w@teapot-analytics.pt' },
    });
    expect(eligibility({ ...ok, status: 'sent' }, sp)).toMatchObject({ why: 'status is sent' });
    expect(eligibility({ ...ok, status: 'superseded' }, sp)).toMatchObject({ eligible: false });
    expect(eligibility({ ...ok, channel: 'whatsapp' }, sp)).toMatchObject({
      why: /manual:whatsapp/,
    });
    expect(eligibility(ok, { ...sp, emails: [] })).toMatchObject({ why: /no email address/ });
    expect(eligibility(ok, { ...sp, emails: ['seed@speakers.invalid'] })).toMatchObject({
      why: /reserved test domain/,
    });
    expect(eligibility({ ...ok, rfcMessageIdGenerated: '<a@b>' }, sp)).toMatchObject({
      why: /already pushed/,
    });
    expect(eligibility(ok, null)).toMatchObject({ why: /no longer exists/ });
  });

  it('reserved domains', () => {
    for (const a of [
      'x@speakers.invalid',
      'x@a.test',
      'x@example.com',
      'x@mail.example.org',
      'x@localhost',
    ]) {
      expect(isReservedAddress(a)).toBe(true);
    }
    for (const a of ['x@outlook.com', 'x@teapot-analytics.pt', 'x@examples.com', 'x@testing.pt']) {
      expect(isReservedAddress(a)).toBe(false);
    }
  });
});

describe('the reply case through the service', () => {
  it('replies to the linked inbound message: thread headers, Reply-To, and the original quoted', async () => {
    const w = world();
    const sp = await addSpeaker(w);
    const { message: original } = await w.inbound.insert(
      inboundInput({
        rfcMessageId: '<orig@teapot-analytics.pt>',
        references: ['<first@mug-lisbon.pt>'],
        subject: 'Re: Speaking at the Winter Meetup',
        from: { name: 'Wendeline Gooseberry', address: 'wendeline@teapot-analytics.pt' },
        replyTo: [{ address: 'w.work@teapot-analytics.pt' }],
        receivedAt: '2020-01-02T10:00:00.000Z',
        bodyText: 'Olá! Yes, count me in.\nW',
        linkedSpeakerId: sp._id,
        linkedEventId: EVENT,
        linkState: 'auto',
      }),
    );
    // The Reply-To is not one of the speaker's addresses: it is allowed because a person put it on the list.
    await w.contacts.insert({
      address: 'w.work@teapot-analytics.pt',
      addedBy: 'organiser',
      addedAt: '2020-01-01T00:00:00.000Z',
      source: 'added_by_human',
    });
    const m = await addMessage(w, sp._id);
    await w.service().push({ write: true });
    const raw = w.session.stored[0]?.raw ?? '';
    const head = libmime.decodeHeaders(raw.slice(0, raw.indexOf('\r\n\r\n'))) as Record<
      string,
      string[]
    >;
    expect(head['in-reply-to']).toEqual(['<orig@teapot-analytics.pt>']);
    expect(head['references']?.[0]?.split(/\s+/)).toEqual([
      '<first@mug-lisbon.pt>',
      '<orig@teapot-analytics.pt>',
    ]);
    expect(head['subject']).toEqual(['Re: Speaking at the Winter Meetup']);
    expect(head['to']).toEqual(['w.work@teapot-analytics.pt']);
    const body = Buffer.from(
      raw
        .slice(raw.indexOf('\r\n\r\n') + 4)
        .replace(/=\r\n/g, '')
        .replace(/=([0-9A-F]{2})/g, '%$1'),
    ).toString();
    const text = decodeURIComponent(body);
    expect(text).toContain('could you send your abstract by Friday?');
    expect(text).toContain(
      'On Thu, 2 Jan 2020, 10:00, Wendeline Gooseberry <wendeline@teapot-analytics.pt> wrote:',
    );
    expect(text).toContain('> Olá! Yes, count me in.');
    expect((await w.messages.findById(m._id))?.inReplyToMessageId).toBe(original._id);
  });
});

describe('the recipient is checked, wherever it came from (review finding)', () => {
  /** An inbound message in the speaker's thread whose Reply-To points somewhere else. */
  async function hijacked(w: World, speakerId: string, replyTo: string) {
    return await w.inbound.insert(
      inboundInput({
        rfcMessageId: '<hijack@teapot-analytics.pt>',
        subject: 'Re: Speaking at the Winter Meetup',
        from: { name: 'Wendeline Gooseberry', address: 'wendeline@teapot-analytics.pt' },
        replyTo: [{ address: replyTo }],
        receivedAt: '2020-01-02T10:00:00.000Z',
        bodyText: 'Please reply to my other address.',
        linkedSpeakerId: speakerId,
        linkedEventId: EVENT,
        linkState: 'auto',
      }),
    );
  }

  it('a Reply-To on a domain nobody vouched for: no draft, no claim, and a task naming the message and the address', async () => {
    const w = world();
    const sp = await addSpeaker(w);
    await hijacked(w, sp._id, 'collector@elsewhere-mail.net');
    const m = await addMessage(w, sp._id);

    const pending = await w.service().pending();
    expect(pending.eligible).toEqual([]);
    expect(pending.notEligible.map((n) => n.why)).toEqual([
      expect.stringMatching(/recipient collector@elsewhere-mail\.net refused/),
    ]);

    const dry = await w.service().push({ write: false });
    expect(dry.outcomes).toMatchObject([
      { messageId: m._id, result: 'recipient_refused', address: 'collector@elsewhere-mail.net' },
    ]);
    expect(dry.outcomes[0]).not.toHaveProperty('taskId');
    expect(await w.tasks.findByEventId(EVENT)).toMatchObject({ items: [] });

    const r = await w.service().push({ write: true });
    expect(r.outcomes).toMatchObject([{ messageId: m._id, result: 'recipient_refused' }]);
    expect(w.sessions).toHaveLength(0); // no Gmail connection was even opened
    expect(appends(w.session)).toHaveLength(0);
    const stored = await w.messages.findById(m._id);
    expect(stored?.rfcMessageIdGenerated).toBeUndefined();
    const { items: tasks } = await w.tasks.findByEventId(EVENT);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.title).toContain(m._id);
    expect(tasks[0]?.title).toContain('collector@elsewhere-mail.net');
    expect(tasks[0]).toMatchObject({
      status: 'open',
      source: 'agent',
      relatedSpeakerId: sp._id,
      milestoneKey: refusedRecipientKey(m._id, 'collector@elsewhere-mail.net'),
    });
    expect(r.outcomes[0]).toMatchObject({ taskId: tasks[0]?._id });

    // Every later push says the same and adds no second task.
    await w.service().push({ write: true });
    expect((await w.tasks.findByEventId(EVENT)).items).toHaveLength(1);
    expect(appends(w.session)).toHaveLength(0);
  });

  it('show refuses it too, rather than print a draft nobody may push', async () => {
    const w = world();
    const sp = await addSpeaker(w);
    await hijacked(w, sp._id, 'collector@elsewhere-mail.net');
    const m = await addMessage(w, sp._id);
    await expect(w.service().show(m._id)).rejects.toBeInstanceOf(RecipientRefusedError);
  });

  it("the speaker's own second address and a listed contact pass; a reserved domain never does", async () => {
    const w = world();
    const sp = await addSpeaker(w, {
      emails: ['wendeline@teapot-analytics.pt', 'w.home@another-isp.pt'],
    });
    await hijacked(w, sp._id, 'W.Home@another-isp.pt');
    await addMessage(w, sp._id);
    expect((await w.service().push({ write: true })).outcomes).toMatchObject([
      { result: 'appended' },
    ]);

    expect(recipientRefusal('x@teapot-analytics.pt', { emails: [] }, true)).toBeNull();
    expect(recipientRefusal('x@teapot-analytics.pt', { emails: [] }, false)).toMatch(/allow-list/);
    // Listed, or even the speaker's own: a reserved test domain is refused all the same.
    expect(recipientRefusal('x@seed.example', { emails: ['x@seed.example'] }, true)).toMatch(
      /reserved/,
    );
  });

  it('a claim settled after the recipient stopped being allowed is not appended: a task instead', async () => {
    const w = world();
    const sp = await addSpeaker(w);
    const m = await addMessage(w, sp._id);
    // Claimed earlier (crash before the APPEND), stale now; since then a hijacking message arrived and the
    // reply target is the one it was claimed with. Simulate that target directly.
    const { message: source } = await hijacked(w, sp._id, 'collector@elsewhere-mail.net');
    await w.messages.updateById(
      m._id,
      {
        rfcMessageIdGenerated: generatedMessageId(m._id, FROM),
        appendClaimedAt: '2026-12-05T09:00:00.000Z',
        inReplyToMessageId: source._id,
      },
      m.version,
    );
    const r = await w.service(() => new Date('2026-12-06T10:00:00.000Z')).push({ write: true });
    expect(r.outcomes).toMatchObject([{ messageId: m._id, result: 'recipient_refused' }]);
    expect(appends(w.session)).toHaveLength(0);
    expect((await w.tasks.findByEventId(EVENT)).items).toHaveLength(1);
  });
});

describe('idempotency under a race (spec 4.4)', () => {
  it('two concurrent pushes of the same message append it once', async () => {
    const w = world();
    const sp = await addSpeaker(w);
    const m = await addMessage(w, sp._id);
    const [a, b] = await Promise.all([
      w.service().push({ write: true }),
      w.service().push({ write: true }),
    ]);
    const results = [...a.outcomes, ...b.outcomes].map((o) => o.result).sort();
    expect(results).toEqual(['appended', 'lost_race']);
    expect(appends(w.session)).toHaveLength(1);
    expect((await w.messages.findById(m._id))?.gmailDraftUid).toBe(100);
  });

  it('one Message-ID can never belong to two messages (the unique index rule)', async () => {
    const w = world();
    const sp = await addSpeaker(w);
    const a = await addMessage(w, sp._id);
    const b = await addMessage(w, sp._id, { kind: 'chase_bio' });
    await w.messages.updateById(a._id, { rfcMessageIdGenerated: '<same@x.pt>' }, a.version);
    await expect(
      w.messages.updateById(b._id, { rfcMessageIdGenerated: '<same@x.pt>' }, b.version),
    ).rejects.toThrow(/Duplicate key/);
  });
});

describe('the claim outlives any APPEND (review finding)', () => {
  it('the stale window is several times the APPEND deadline', () => {
    expect(STALE_CLAIM_MS).toBeGreaterThanOrEqual(5 * APPEND_TIMEOUT_MS);
  });

  it('an APPEND that does not answer in time has its connection CLOSED, so it cannot land later', async () => {
    const hung = new FakeAppendSession();
    hung.hangAppend = true;
    const writer = new ImapDraftsWriter(() => hung, [], 20);
    await expect(writer.appendDraft(Buffer.from('a'))).rejects.toThrow(
      /did not answer within 0 s: connection closed/,
    );
    expect(hung.calls.map((c) => c.method)).toEqual(['connect', 'list', 'append', 'close']);
    // The writer connects afresh for the next APPEND.
    hung.hangAppend = false;
    await writer.appendDraft(Buffer.from('b'));
    expect(hung.calls.filter((c) => c.method === 'connect')).toHaveLength(2);
    await writer.close();
  });
});

describe('a Message-ID already held by another message (review finding)', () => {
  it('is reported as what it is, not as a lost race, and nothing is appended', async () => {
    const w = world();
    const sp = await addSpeaker(w);
    const a = await addMessage(w, sp._id);
    const b = await addMessage(w, sp._id, { kind: 'chase_bio', status: 'superseded' });
    const id = generatedMessageId(a._id, FROM);
    // b (not current, so never pushed itself) carries a's Message-ID: written by hand, or by a bug.
    await w.messages.updateById(b._id, { rfcMessageIdGenerated: id }, b.version);
    const r = await w.service().push({ write: true });
    // (b itself shows as an unconfirmed claim, left alone while fresh: that is status's business.)
    expect(r.outcomes.filter((o) => o.messageId === a._id)).toEqual([
      { messageId: a._id, result: 'message_id_taken', rfcMessageId: id },
    ]);
    expect(r.outcomes.map((o) => o.result)).not.toContain('lost_race');
    expect(appends(w.session)).toHaveLength(0);
    expect((await w.messages.findById(a._id))?.rfcMessageIdGenerated).toBeUndefined();
  });
});

describe('a claim that was never confirmed', () => {
  it('a failed APPEND leaves the claim; a fresh claim is left alone, a stale one is checked in Gmail first', async () => {
    const w = world({ failAppend: () => new Error('connection reset') });
    const sp = await addSpeaker(w);
    const m = await addMessage(w, sp._id);
    let now = new Date('2026-12-05T10:00:00.000Z');
    const r1 = await w.service(() => now).push({ write: true });
    expect(r1.outcomes).toHaveLength(1);
    expect(r1.outcomes[0]?.result).toBe('failed');
    expect(r1.outcomes[0]?.result === 'failed' ? r1.outcomes[0].error : '').toMatch(
      /connection reset/,
    );
    expect((await w.messages.findById(m._id))?.rfcMessageIdGenerated).toBeDefined();

    // Within the stale window: left alone (another push may be mid-APPEND).
    now = new Date(now.getTime() + 60_000);
    const r2 = await w.service(() => now).push({ write: true });
    expect(r2.outcomes).toMatchObject([{ result: 'claimed_elsewhere' }]);

    // After it: not found in Drafts by its Message-ID, so appended again under the SAME Message-ID.
    w.session.failAppend = undefined;
    now = new Date(now.getTime() + STALE_CLAIM_MS);
    const r3 = await w.service(() => now).push({ write: true });
    expect(r3.outcomes).toMatchObject([{ result: 'appended' }]);
    expect(w.session.stored).toHaveLength(1);
    expect(w.session.stored[0]?.raw).toContain(`Message-ID: ${generatedMessageId(m._id, FROM)}`);

    // And a later push: nothing.
    expect((await w.service(() => now).push({ write: true })).outcomes).toEqual([]);
  });

  it('a stale claim whose draft IS in Gmail is recorded, not appended again', async () => {
    const w = world();
    const sp = await addSpeaker(w);
    const m = await addMessage(w, sp._id);
    const id = generatedMessageId(m._id, FROM);
    // The APPEND reached Gmail but the process died before recording it.
    w.session.stored.push({ uid: 55, raw: `From: x\r\nMessage-ID: ${id}\r\n\r\nbody` });
    await w.messages.updateById(
      m._id,
      { rfcMessageIdGenerated: id, appendClaimedAt: '2026-12-05T09:00:00.000Z' },
      m.version,
    );
    const r = await w.service(() => new Date('2026-12-05T10:00:00.000Z')).push({ write: true });
    expect(r.outcomes).toEqual([{ messageId: m._id, result: 'found_in_gmail', uid: 55 }]);
    expect(appends(w.session)).toHaveLength(0);
    expect((await w.messages.findById(m._id))?.appendedAt).toBeDefined();
  });
});

describe("an 'error' event after connect() (review finding)", () => {
  const PASSWORD = 'abcd efgh ijkl mnop';
  /** Resolves once the fake has received an APPEND. */
  const appendReached = async (s: FakeAppendSession) => {
    while (!s.calls.some((c) => c.method === 'append')) {
      await new Promise((r) => setImmediate(r));
    }
  };

  it('fails the APPEND in flight, sanitized; the claim stays unconfirmed for the next push to settle', async () => {
    const w = world();
    w.session.hangAppend = true;
    const sp = await addSpeaker(w);
    const m = await addMessage(w, sp._id);
    const pushing = w.service().push({ write: true });
    await appendReached(w.session);
    // What imapflow does on a dropped socket: emit, with whatever the library's message holds.
    w.session.emit('error', new Error(`Socket closed after LOGIN "organiser" "${PASSWORD}"`));
    const r = await pushing;
    expect(r.outcomes).toMatchObject([{ messageId: m._id, result: 'failed' }]);
    const error = r.outcomes[0]?.result === 'failed' ? r.outcomes[0].error : '';
    expect(error).toMatch(/^Drafts APPEND failed: Socket closed/);
    expect(error).not.toContain(PASSWORD);
    expect(error).not.toContain(PASSWORD.replaceAll(' ', ''));
    const stored = await w.messages.findById(m._id);
    expect(stored?.rfcMessageIdGenerated).toBe(generatedMessageId(m._id, FROM));
    expect(stored?.appendedAt).toBeUndefined();
  });

  it('a session that emitted an error is dropped: the next call connects afresh', async () => {
    const made: FakeAppendSession[] = [];
    const writer = new ImapDraftsWriter(() => {
      const s = new FakeAppendSession();
      made.push(s);
      return s;
    });
    await writer.appendDraft(Buffer.from('a'));
    made[0]?.emit('error', new Error('read ECONNRESET')); // between two calls: heard, not thrown
    await writer.appendDraft(Buffer.from('b'));
    expect(made).toHaveLength(2);
    expect(made[1]?.stored).toHaveLength(1);
  });

  it('the reader too: an error during a SEARCH fails the lookup, sanitized, and does not crash', async () => {
    const s = new FakeExamineSession([]);
    s.search = () => new Promise<never>(() => undefined);
    const reader = new ImapDraftsReader(() => s, [PASSWORD]);
    const looking = reader.locate({ messageId: '<x@mug-lisbon.pt>' });
    while (!s.calls.some((c) => c.method === 'getMailboxLock')) {
      await new Promise((r) => setImmediate(r));
    }
    s.emit('error', new Error(`connection lost (${PASSWORD})`));
    await expect(looking).rejects.toThrow(/^EXAMINE\/SEARCH failed: connection lost/);
    await expect(looking).rejects.not.toThrow(PASSWORD);
  });
});

describe('status: the database against Gmail', () => {
  it('current, superseded, and missing (deleted in Gmail) are told apart; missing is never re-appended', async () => {
    const w = world();
    const sp = await addSpeaker(w);
    const a = await addMessage(w, sp._id);
    const b = await addMessage(w, sp._id, { kind: 'chase_bio' });
    const c = await addMessage(w, sp._id, { kind: 'chase_photo' });
    await w.service().push({ write: true });
    // b is superseded by the Speakers agent; c's draft is deleted in Gmail by hand.
    await w.messages.updateWithRetry(b._id, () => ({ status: 'superseded' }));
    const cUid = (await w.messages.findById(c._id))?.gmailDraftUid;
    w.session.stored.splice(
      w.session.stored.findIndex((d) => d.uid === cUid),
      1,
    );

    const rows = await w.service().status();
    const byId = new Map(rows.map((r) => [r.message._id, r]));
    expect(byId.get(a._id)).toMatchObject({
      current: true,
      confirmed: true,
      gmail: { state: 'present' },
    });
    expect(byId.get(b._id)).toMatchObject({ current: false, gmail: { state: 'present' } });
    expect(byId.get(c._id)).toMatchObject({ current: true, gmail: { state: 'missing' } });

    const again = await w.service().push({ write: true });
    expect(again.outcomes).toEqual([]);
    expect(appends(w.session)).toHaveLength(3);
  });
});
