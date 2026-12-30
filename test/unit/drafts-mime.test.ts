import libmime from 'libmime';
import { describe, expect, it } from 'vitest';
import {
  buildMime,
  encodeQuotedPrintable,
  encodeWords,
  rfc5322Date,
  type OutgoingMessage,
} from '../../parked/drafts/mime.js';

/**
 * Spec 7: UTF-8 end to end, RFC 2047 headers, quoted-printable body, never raw 8-bit. Decoding is done
 * INDEPENDENTLY of the encoder: headers with libmime (another implementation), the body with the plain
 * RFC 2045 rule written out below.
 */

const PT = 'Olá, até já';
const UK = 'З повагою, Владислава Приходько';

/** RFC 2045 6.7 decoding: soft line breaks removed, `=XX` to bytes, everything else as is. */
function decodeQp(qp: string): Buffer {
  const joined = qp.replace(/=\r\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i++) {
    if (joined[i] === '=') {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(joined.charCodeAt(i));
  }
  return Buffer.from(bytes);
}

function parse(mime: string): { headers: Record<string, string[]>; body: string; raw: string } {
  const split = mime.indexOf('\r\n\r\n');
  const head = mime.slice(0, split);
  return {
    headers: libmime.decodeHeaders(head),
    body: mime.slice(split + 4),
    raw: head,
  };
}

const msg = (over: Partial<OutgoingMessage> = {}): OutgoingMessage => ({
  from: { name: 'Organiser', address: 'organiser@mug.invalid' },
  to: [{ name: 'Wendeline Gooseberry', address: 'wendeline@speakers.invalid' }],
  subject: 'Your abstract',
  messageId: '<mug-agents.m4b.aaaaaaaaaaaaaaaaaaaaaaaa@mug.invalid>',
  date: new Date('2026-12-05T14:03:09.000Z'),
  body: 'Hello',
  ...over,
});

describe('MIME encoding (spec 7)', () => {
  it.each([
    ['Portuguese', PT],
    ['Ukrainian', UK],
    ['both, long', `${PT} — ${UK} — ${PT} — ${UK}`],
  ])('%s: subject and body come back byte-identical', (_name, text) => {
    const mime = buildMime(msg({ subject: text, body: text }));
    const { headers, body } = parse(mime);
    const subject = libmime.decodeWords(headers['subject']?.[0] ?? '');
    expect(Buffer.from(subject, 'utf8').equals(Buffer.from(text, 'utf8'))).toBe(true);
    const decoded = decodeQp(body.replace(/\r\n$/, ''));
    expect(decoded.equals(Buffer.from(text, 'utf8'))).toBe(true);
  });

  it('a multi-line body comes back identical in canonical CRLF form', () => {
    const text = `${PT}\n\n${UK}\n=== not a soft break ===\nend with a space `;
    const { body } = parse(buildMime(msg({ body: text })));
    const decoded = decodeQp(body.replace(/\r\n$/, '')).toString('utf8');
    expect(decoded).toBe(text.replace(/\n/g, '\r\n'));
  });

  it('a non-ASCII display name is encoded and decodes back', () => {
    const mime = buildMime(
      msg({ to: [{ name: 'Владислава Приходько', address: 'v@mug.invalid' }] }),
    );
    const to = parse(mime).headers['to']?.[0] ?? '';
    expect(libmime.decodeWords(to)).toBe('Владислава Приходько <v@mug.invalid>');
  });

  it('is 7-bit clean, CRLF only, every line at most 78 characters (never raw 8-bit)', () => {
    const mime = buildMime(
      msg({
        subject: `${UK} ${UK} ${PT}`,
        body: `${UK.repeat(10)}\n${PT.repeat(20)}`,
        references: Array.from(
          { length: 6 },
          (_, i) => `<ref-${String(i)}.abcdefghij@mail.invalid>`,
        ),
        inReplyTo: '<ref-5.abcdefghij@mail.invalid>',
      }),
    );
    expect([...Buffer.from(mime, 'utf8')].every((b) => b < 0x80)).toBe(true);
    expect(mime.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    for (const line of mime.split('\r\n')) expect(line.length).toBeLessThanOrEqual(78);
  });

  it('has the headers a draft needs, and the reply headers only when given', () => {
    const own = parse(buildMime(msg()));
    expect(Object.keys(own.headers).sort()).toEqual(
      [
        'content-transfer-encoding',
        'content-type',
        'date',
        'from',
        'message-id',
        'mime-version',
        'subject',
        'to',
      ].sort(),
    );
    expect(own.headers['content-type']?.[0]).toBe('text/plain; charset=UTF-8');
    expect(own.headers['date']?.[0]).toBe('Sat, 05 Dec 2026 14:03:09 +0000');
    const reply = parse(
      buildMime(
        msg({ inReplyTo: '<a@x.invalid>', references: ['<z@x.invalid>', '<a@x.invalid>'] }),
      ),
    );
    expect(reply.headers['in-reply-to']).toEqual(['<a@x.invalid>']);
    expect(reply.headers['references']?.[0]?.replace(/\s+/g, ' ')).toBe(
      '<z@x.invalid> <a@x.invalid>',
    );
  });

  it('refuses a malformed Message-ID or address rather than writing a broken message', () => {
    expect(() => buildMime(msg({ messageId: 'no-brackets@x' }))).toThrow(/Message-ID/);
    // In-Reply-To and References alike: one behaviour, a throw, never a silent drop.
    expect(() => buildMime(msg({ inReplyTo: 'no-brackets@x' }))).toThrow(/In-Reply-To/);
    expect(() =>
      buildMime(msg({ inReplyTo: '<a@x.invalid>', references: ['<a@x.invalid>', 'junk'] })),
    ).toThrow(/References/);
    expect(() => buildMime(msg({ to: [{ address: 'not an address' }] }))).toThrow(/address/);
    expect(() => buildMime(msg({ to: [] }))).toThrow(/at least one/);
  });

  it.each([
    ['a double space', 'LISBON - NOV  2026'],
    ['a tab', 'a\tb'],
    ['a long single-spaced ASCII subject', 'word '.repeat(30).trim()],
  ])('ASCII subject with %s comes back exact', (_n, subject) => {
    const head = parse(buildMime(msg({ subject }))).headers['subject']?.[0] ?? '';
    expect(libmime.decodeWords(head)).toBe(subject);
  });

  it('a header value cannot inject a header', () => {
    const mime = buildMime(msg({ subject: 'Hi\r\nBcc: someone@evil.invalid' }));
    expect(parse(mime).headers['bcc']).toBeUndefined();
  });

  it('encoded-words never split a character and stay within 75 characters', () => {
    for (const w of encodeWords(UK.repeat(5))) {
      expect(w.length).toBeLessThanOrEqual(75);
      expect(libmime.decodeWords(w)).not.toContain('�');
    }
  });

  it('quoted-printable: = is encoded, trailing whitespace is encoded, soft breaks at 76', () => {
    expect(encodeQuotedPrintable('a=b')).toBe('a=3Db');
    expect(encodeQuotedPrintable('end ')).toBe('end=20');
    for (const line of encodeQuotedPrintable('x'.repeat(300)).split('\r\n')) {
      expect(line.length).toBeLessThanOrEqual(76);
    }
  });

  it('RFC 5322 dates are in UTC', () => {
    expect(rfc5322Date(new Date('2027-02-19T18:30:00.000Z'))).toBe(
      'Fri, 19 Feb 2027 18:30:00 +0000',
    );
  });
});
