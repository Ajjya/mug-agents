import { existsSync, readFileSync } from 'node:fs';
import libmime from 'libmime';
import { describe, expect, it } from 'vitest';
import { buildMime, isMessageId } from '../../parked/drafts/mime.js';
import {
  pickReplySource,
  quoteOriginal,
  replyHeaders,
  replySubject,
  standaloneHeaders,
  type ReplySource,
} from '../../parked/drafts/threading.js';

/**
 * Spec 6. The reply case is checked against REAL stored headers: `npm run drafts -- export-reply-sources`
 * writes the headers (never a body) of a few stored inbound messages to a git-ignored file, and the suite
 * below runs over them. Where that file does not exist (a fresh clone, CI) it is skipped, and the fictional
 * twin underneath, built to the same shapes, still runs.
 */

const REAL = 'private/drafts/reply-sources.json';
const real: ReplySource[] = existsSync(REAL)
  ? (JSON.parse(readFileSync(REAL, 'utf8')) as ReplySource[])
  : [];

/** Fictional, but shaped like the real ones: a Reply-To, a References chain, a `Re:` subject. */
const fictional: [ReplySource, ReplySource] = [
  {
    _id: 'a'.repeat(24),
    rfcMessageId: '<CAF1abc.def@mail.invalid>',
    references: ['<first@mug.invalid>', '<second@speakers.invalid>'],
    subject: 'RE: Winter Meetup — abstract',
    from: { name: 'Wendeline Gooseberry', address: 'wendeline@speakers.invalid' },
    replyTo: [{ name: 'Wendeline (work)', address: 'w.gooseberry@teapot.invalid' }],
    receivedAt: '2026-11-20T09:15:00.000Z',
  },
  {
    _id: 'b'.repeat(24),
    rfcMessageId: '<plain@speakers.invalid>',
    subject: 'Speaking at the Winter Meetup',
    from: { address: 'oswin@speakers.invalid' },
    receivedAt: '2026-11-21T09:15:00.000Z',
  },
];

function checkReply(source: ReplySource): void {
  const h = replyHeaders(source);
  // In-Reply-To: the original's Message-ID.
  expect(h.inReplyTo).toBe(source.rfcMessageId);
  // References: the original's well-formed References, in order, then its Message-ID, nothing else.
  const expected = [
    ...new Set([
      ...(source.references ?? []).map((r) => r.trim()).filter(isMessageId),
      source.rfcMessageId ?? '',
    ]),
  ];
  expect(h.references).toEqual(expected);
  expect(h.references?.at(-1)).toBe(source.rfcMessageId);
  // Subject: Re: once.
  expect(h.subject).toMatch(/^re\s*(\[\d+\])?\s*:/i);
  expect(h.subject.match(/^\s*re\s*(\[\d+\])?\s*:\s*re\s*:/i)).toBeNull();
  if (/^\s*re\s*:/i.test(source.subject)) expect(h.subject).toBe(source.subject.trim());
  else expect(h.subject).toBe(`Re: ${source.subject.trim()}`);
  // To: Reply-To when present, otherwise From.
  const replyTo = source.replyTo ?? [];
  expect(h.to.map((a) => a.address)).toEqual(
    replyTo.length > 0 ? replyTo.map((a) => a.address) : [source.from.address],
  );
  // And the message built from them carries exactly those headers.
  const mime = buildMime({
    from: { address: 'organiser@mug.invalid' },
    to: h.to,
    subject: h.subject,
    messageId: '<mug-agents.m4b.cccccccccccccccccccccccc@mug.invalid>',
    date: new Date('2026-12-05T10:00:00.000Z'),
    inReplyTo: h.inReplyTo,
    references: h.references,
    body: 'Thanks!',
  });
  const head = libmime.decodeHeaders(mime.slice(0, mime.indexOf('\r\n\r\n'))) as Record<
    string,
    string[]
  >;
  expect(head['in-reply-to']).toEqual([source.rfcMessageId]);
  expect(head['references']?.[0]?.split(/\s+/)).toEqual(expected);
  expect(libmime.decodeWords(head['subject']?.[0] ?? '')).toBe(h.subject);
}

describe('threading, reply case (spec 6)', () => {
  describe.skipIf(real.length === 0)(`against real stored headers (${REAL})`, () => {
    it.each(real.map((s, i) => [i, s] as const))('real message #%i', (_i, source) => {
      checkReply(source);
    });
  });

  it.each(fictional.map((s) => [s.subject, s] as const))('fictional twin: %s', (_s, source) => {
    checkReply(source);
  });

  it('never doubles Re:', () => {
    expect(replySubject('Re: Talk')).toBe('Re: Talk');
    expect(replySubject('RE: Talk')).toBe('RE: Talk');
    expect(replySubject('re:Talk')).toBe('re:Talk');
    expect(replySubject('Re[2]: Talk')).toBe('Re[2]: Talk');
    expect(replySubject('  Re : Talk ')).toBe('Re : Talk');
    expect(replySubject('Talk')).toBe('Re: Talk');
    expect(replySubject('Fwd: Talk')).toBe('Re: Fwd: Talk');
    expect(replySubject('Regarding the talk')).toBe('Re: Regarding the talk');
  });

  it("drops a malformed entry of the original's References, but refuses a malformed Message-ID to reply to", () => {
    const h = replyHeaders({ ...fictional[0], references: ['<first@mug.invalid>', 'junk', '<>'] });
    expect(h.references).toEqual(['<first@mug.invalid>', '<CAF1abc.def@mail.invalid>']);
    expect(() => replyHeaders({ ...fictional[0], rfcMessageId: 'no-brackets@x' })).toThrow(
      /malformed Message-ID/,
    );
  });

  it('does not repeat a Message-ID already in References', () => {
    const h = replyHeaders({ ...fictional[1], references: ['<plain@speakers.invalid>'] });
    expect(h.references).toEqual(['<plain@speakers.invalid>']);
  });

  it('refuses to reply to a message with no Message-ID', () => {
    const { rfcMessageId: _omit, ...noId } = fictional[1];
    expect(() => replyHeaders(noId)).toThrow(/no Message-ID/);
  });
});

describe('threading, a message of our own (spec 6)', () => {
  it('no In-Reply-To, no References, the subject as written, to the speaker', () => {
    const h = standaloneHeaders({ name: 'Oswin', address: 'oswin@speakers.invalid' }, 'Thank you!');
    expect(h).toEqual({
      to: [{ name: 'Oswin', address: 'oswin@speakers.invalid' }],
      subject: 'Thank you!',
    });
    const mime = buildMime({
      from: { address: 'organiser@mug.invalid' },
      ...h,
      messageId: '<x@mug.invalid>',
      date: new Date(),
      body: 'Thanks',
    });
    expect(mime).not.toMatch(/^In-Reply-To:/im);
    expect(mime).not.toMatch(/^References:/im);
  });
});

describe('pickReplySource: which inbound message a draft answers', () => {
  const S = 'd'.repeat(24);
  const E = 'e'.repeat(24);
  const linked = (over: Partial<ReplySource>): ReplySource => ({
    ...fictional[1],
    linkedSpeakerId: S,
    linkedEventId: E,
    ...over,
  });
  const draft = {
    kind: 'chase_abstract' as const,
    speakerId: S,
    eventId: E,
    createdAt: '2026-11-25T00:00:00.000Z',
  };

  it('the latest message linked to that speaker and event, received before the draft', () => {
    const picked = pickReplySource(draft, [
      linked({ _id: '1'.repeat(24), receivedAt: '2026-11-10T00:00:00.000Z' }),
      linked({ _id: '2'.repeat(24), receivedAt: '2026-11-20T00:00:00.000Z' }),
      linked({ _id: '3'.repeat(24), receivedAt: '2026-11-30T00:00:00.000Z' }), // after the draft
      linked({
        _id: '4'.repeat(24),
        receivedAt: '2026-11-21T00:00:00.000Z',
        linkedEventId: 'f'.repeat(24),
      }),
      linked({
        _id: '5'.repeat(24),
        receivedAt: '2026-11-22T00:00:00.000Z',
        rfcMessageId: undefined,
      }),
    ]);
    expect(picked?._id).toBe('2'.repeat(24));
  });

  it('a thank-you answers nothing; nothing linked means a message of our own', () => {
    expect(pickReplySource({ ...draft, kind: 'thank_you' }, [linked({})])).toBeUndefined();
    expect(pickReplySource(draft, [])).toBeUndefined();
  });
});

describe('the original quoted beneath a reply (spec 7)', () => {
  it('an attribution line in the event time zone, then every line quoted', () => {
    const q = quoteOriginal(
      {
        from: { name: 'Wendeline Gooseberry', address: 'w@speakers.invalid' },
        receivedAt: '2026-11-20T09:15:00.000Z',
      },
      'Olá!\r\n\r\nAté já,\nW\n',
      'Europe/Lisbon',
    );
    expect(q).toBe(
      'On Fri, 20 Nov 2026, 09:15, Wendeline Gooseberry <w@speakers.invalid> wrote:\n> Olá!\n>\n> Até já,\n> W',
    );
  });
});
