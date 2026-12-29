import { describe, expect, it } from 'vitest';
import { splitQuoted } from '../../src/inbox/quoted.js';
import { FakeGmail } from '../support/fake-gmail.js';
import { FakeImapSession } from '../support/fake-imap.js';
import { buildInboxHarness } from '../support/inbox-harness.js';
import { ImapGmailClient } from '../../src/inbox/imap.client.js';

const GMAIL = [
  'Yes, 12 December works for me. The abstract follows in a separate mail.',
  'Thanks,',
  'Rui',
  '',
  'On Tue, 3 Nov 2026 at 10:12, Ana Costa <ana@example.invalid> wrote:',
  '',
  '> Could you speak on 12 December?',
  '> Please send an abstract (attached: abstract-v1.pdf).',
  '>',
  '> On Mon, 26 Oct 2026 at 09:00, Rui Alves <rui@example.invalid> wrote:',
  '> > Earlier abstract: Vector search in practice.',
].join('\n');

const OUTLOOK = [
  'Confirmed, see you then.',
  '',
  'From: Ana Costa <ana@example.invalid>',
  'Sent: Tuesday, 3 November 2026 10:12',
  'To: Rui Alves',
  'Subject: Talk on 12 December',
  '',
  'Could you speak on 12 December?',
  'My old abstract is below.',
].join('\r\n');

describe('splitQuoted (email-reply-parser): the newest message stays, the history is cut', () => {
  it('a Gmail "On <date> X wrote:" reply, nested quotes included', () => {
    const r = splitQuoted(GMAIL);
    expect(r.text).toBe(
      'Yes, 12 December works for me. The abstract follows in a separate mail.\nThanks,\nRui',
    );
    expect(r.text).not.toMatch(/wrote:|Vector search|abstract-v1|>/);
    expect(r.full).toBe(GMAIL); // nothing is lost
  });

  it('an Outlook From:/Sent:/To:/Subject: block', () => {
    const r = splitQuoted(OUTLOOK);
    expect(r.text).toBe('Confirmed, see you then.');
    expect(r.full).toBe(OUTLOOK);
  });

  it('a run of ">" lines with no attribution line', () => {
    const t = 'Agreed.\n\n> the old text\n> more of it\n';
    expect(splitQuoted(t).text).toBe('Agreed.');
  });

  it('no quoted history: unchanged, and no full copy is kept', () => {
    const t = 'Hello,\n\nNo history here.\n\nRegards,\nRui\n-- \nRui Alves';
    expect(splitQuoted(t)).toEqual({ text: t });
  });

  it('only a quote (nothing above it): the body is kept as it came', () => {
    const t = '> forwarded text only\n> nothing new';
    expect(splitQuoted(t)).toEqual({ text: t });
  });
});

describe('at ingestion', () => {
  it('bodyText is the newest message, bodyFull the original; the redacted text and the model see only the newest', async () => {
    const gmail = FakeGmail.empty();
    gmail.receive({
      id: 'q1',
      threadId: 'tq1',
      labels: ['Label_1'],
      receivedAt: '2026-10-30T09:00:00.000Z',
      from: 'Rui <rui@example.invalid>',
      to: 'organiser@mug.invalid',
      subject: 'Re: Talk',
      messageId: '<q1@example.invalid>',
      body: GMAIL,
      attachments: [],
    });
    gmail.receive({
      id: 'q2',
      threadId: 'tq2',
      labels: ['Label_1'],
      receivedAt: '2026-10-30T10:00:00.000Z',
      from: 'Rui <rui@example.invalid>',
      to: 'organiser@mug.invalid',
      subject: 'Hi',
      messageId: '<q2@example.invalid>',
      body: 'A fresh message.',
      attachments: [],
    });
    const client = new ImapGmailClient(
      () => new FakeImapSession(gmail),
      ['mug-agents', 'mug-maybe'],
    );
    const h = buildInboxHarness({ gmail, client });
    await h.service.poll({ now: new Date('2026-11-01T12:00:00.000Z') });
    const a = await h.repos.inbound.findByGmailId('q1');
    expect(await h.repos.inbound.getRawBody(a?._id ?? '')).toMatch(/^Yes, 12 December/);
    expect(await h.repos.inbound.getRawBody(a?._id ?? '')).not.toMatch(/Vector search/);
    expect(a?.bodyRedacted).not.toMatch(/Vector search|abstract-v1/);
    // a read never returns the raw original
    expect(JSON.stringify(a)).not.toMatch(/Vector search/);
    const b = await h.repos.inbound.findByGmailId('q2');
    expect(await h.repos.inbound.getRawBody(b?._id ?? '')).toBe('A fresh message.');
  });
});

/** The real shape of g074: a reply above TWO nested Outlook blocks, each under a line of underscores. */
const NESTED_OUTLOOK = [
  'Hi Otto,',
  '',
  'Thursday works for the room. We can host up to 60 people.',
  '',
  'Best,',
  'Mira',
  '',
  '________________________________',
  'From: Otto Brambleworth <otto@example.invalid>',
  'Sent: Tuesday, October 13, 2026 3:40 PM',
  'To: Mira Snodgrass <mira@example.invalid>; Pip Gooseberry',
  'Cc: events@example.invalid <events@example.invalid>; Zara Fogwhistle',
  'Subject: Re: RE: Venue & catering for MUG Lisbon #3 & Lisbon JUG',
  '',
  'Hi Mira, would Thursday work?',
  '',
  '________________________________',
  'From: Elowen Dandelion <elowen@example.invalid>',
  'Sent: Tuesday, October 13, 2026 9:05 AM',
  'To: Otto Brambleworth <otto@example.invalid>',
  'Cc: events@example.invalid <events@example.invalid>',
  'Subject: Re: Venue & catering for MUG Lisbon #3 & Lisbon JUG',
  '',
  'The first message of the thread.',
].join('\n');

describe('the Outlook form email-reply-parser misses: header blocks under a line of underscores', () => {
  it('two nested blocks: bodyText keeps only the newest message, the full text is kept apart', () => {
    const r = splitQuoted(NESTED_OUTLOOK);
    expect(r.text).toBe(
      'Hi Otto,\n\nThursday works for the room. We can host up to 60 people.\n\nBest,\nMira',
    );
    expect(r.text).not.toMatch(/_{5}|From:|Sent:|would Thursday|first message/);
    expect(r.full).toBe(NESTED_OUTLOOK);
  });

  it('a bare From:/Sent:/To: block without the underscore line, in Portuguese too', () => {
    expect(
      splitQuoted(
        'Combinado.\n\nDe: Ana <a@example.invalid>\nEnviado: terça-feira\nPara: Rui\nAssunto: Sala\n\nAntigo.',
      ).text,
    ).toBe('Combinado.');
  });

  it('a lone From: or Date: line in the message itself is not a header block', () => {
    const t =
      'The meetup details:\nDate: Tuesday, 12 December, 18:30\nVenue: the usual place\n\nFrom: the organisers, with thanks.';
    expect(splitQuoted(t)).toEqual({ text: t });
  });

  it('through ingestion: the stored body is the newest message only', async () => {
    const gmail = FakeGmail.empty();
    gmail.receive({
      id: 'o1',
      threadId: 't-o1',
      labels: ['Label_1'],
      receivedAt: '2026-10-30T09:00:00.000Z',
      from: 'Mira <mira@example.invalid>',
      to: 'organiser@mug.invalid',
      subject: 'RE: Venue',
      messageId: '<o1@example.invalid>',
      body: NESTED_OUTLOOK,
      attachments: [],
    });
    const h = buildInboxHarness({ gmail });
    await h.service.poll({ now: new Date('2026-11-01T12:00:00.000Z') });
    const m = await h.repos.inbound.findByGmailId('o1');
    expect(await h.repos.inbound.getRawBody(m?._id ?? '')).toMatch(/Mira$/);
  });
});
