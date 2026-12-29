import { describe, expect, it } from 'vitest';
import { decodeEntities, normaliseBody, prepareBody } from '../../src/inbox/normalise.js';
import { FakeGmail, type FixtureMessage } from '../support/fake-gmail.js';
import { buildInboxHarness } from '../support/inbox-harness.js';

const NOW = new Date('2026-11-01T12:00:00.000Z');

/** What a marketing mail looks like: the content is three lines, the rest is padding. */
const PAD = '&#8199;&#847; &shy;'.repeat(300);
const MARKETING = `Your registration is confirmed.${PAD}\n\n\n\nSee you at the meetup &amp; bring a friend.${PAD}\nTable:   Name  |   Seats\t\t\tAda | 4 ${PAD}`;

describe('normaliseBody (pure)', () => {
  it('decodes entities, strips invisible padding, collapses whitespace', () => {
    const n = normaliseBody(MARKETING, 20_000);
    expect(n.text).toBe(
      'Your registration is confirmed.\n\nSee you at the meetup & bring a friend.\nTable: Name | Seats Ada | 4',
    );
    expect(n.truncated).toBe(false);
    expect(MARKETING.length).toBeGreaterThan(8000); // about 8KB for 3 lines of content
    expect(n.text.length).toBeLessThan(120);
  });

  it('decodes once only (no double decoding) and leaves unknown entities and a bare ampersand alone', () => {
    expect(decodeEntities('&amp;lt; &unknownthing; AT&T &#x41;&#66;')).toBe(
      '&lt; &unknownthing; AT&T AB',
    );
    expect(decodeEntities('&#0; &#55296; &#1114112;')).toBe('  '); // invalid code points vanish
  });

  it('removes zero-width characters and the soft hyphen, and maps exotic spaces to a plain one', () => {
    expect(normaliseBody('a​b­c͏d﻿e f g　h', 100).text).toBe('abcde f g h');
  });

  it('caps the stored body and says it did', () => {
    const n = normaliseBody('x'.repeat(50), 20);
    expect(n).toEqual({ text: 'x'.repeat(20), truncated: true });
    expect(normaliseBody('x'.repeat(20), 20).truncated).toBe(false);
  });

  it('is idempotent', () => {
    const once = normaliseBody(MARKETING, 20_000).text;
    expect(normaliseBody(once, 20_000).text).toBe(once);
  });

  it('keeps ordinary text exactly, line structure included', () => {
    const t = 'Hi Ana,\n\nCan you speak on 12 December?\n\nThanks,\nVlad';
    expect(normaliseBody(t, 1000).text).toBe(t);
  });
});

const msg = (
  over: Partial<FixtureMessage> & Pick<FixtureMessage, 'id' | 'threadId'>,
): FixtureMessage => ({
  labels: ['Label_1'],
  receivedAt: '2026-10-30T09:00:00.000Z',
  from: 'Meetup <info@people.invalid>',
  to: 'organiser@mug.invalid',
  subject: `Subject ${over.id}`,
  messageId: `<${over.id}@people.invalid>`,
  body: 'Body',
  attachments: [],
  ...over,
});

describe('ingestion normalises NEW messages', () => {
  it('stores the normalised body, records whether it was cut, and the model gets the short text', async () => {
    const gmail = FakeGmail.empty();
    gmail.receive(msg({ id: 'm1', threadId: 't1', body: MARKETING }));
    gmail.receive(msg({ id: 'm2', threadId: 't2', body: `${'long '.repeat(100)}end` }));
    const h = buildInboxHarness({ gmail, config: { bodyMaxChars: 200 } });
    await h.service.poll({ now: NOW });
    const one = await h.repos.inbound.findByGmailId('m1');
    expect(await h.repos.inbound.getRawBody(one?._id ?? '')).toMatch(
      /^Your registration is confirmed\./,
    );
    expect(await h.repos.inbound.getRawBody(one?._id ?? '')).not.toMatch(/&#|&shy|͏/);
    expect(one?.bodyTruncated).toBe(false);
    const two = await h.repos.inbound.findByGmailId('m2');
    expect((await h.repos.inbound.getRawBody(two?._id ?? ''))?.length).toBeLessThanOrEqual(200);
    expect((await h.repos.inbound.getRawBody(two?._id ?? ''))?.length).toBeGreaterThan(190);
    expect(two?.bodyTruncated).toBe(true);
    for (const p of h.model.prompts) expect(p).not.toMatch(/&#8199;|&shy;/);
  });
});

describe('repair-bodies: opt-in, and a dry run by default', () => {
  async function legacy() {
    const gmail = FakeGmail.empty();
    gmail.receive(msg({ id: 'a', threadId: 't1', body: 'Plain and fine.' }));
    gmail.receive(msg({ id: 'b', threadId: 't2', body: 'placeholder b' }));
    gmail.receive(msg({ id: 'c', threadId: 't3', body: 'placeholder c' }));
    const h = buildInboxHarness({ gmail });
    await h.service.poll({ now: NOW });
    // two messages stored BEFORE normalisation existed: padded, and one with a bad stored body
    const ids: Record<string, string> = {};
    for (const g of ['a', 'b', 'c']) ids[g] = (await h.repos.inbound.findByGmailId(g))?._id ?? '';
    const repo = h.repos.inbound as unknown as { legacyBody(id: string, t: string): void };
    repo.legacyBody(ids['b'] ?? '', MARKETING);
    repo.legacyBody(ids['c'] ?? '', 'undefined\r\n');
    return { h, ids };
  }
  const snapshot = async (
    h: Awaited<ReturnType<typeof legacy>>['h'],
    ids: Record<string, string>,
  ) =>
    JSON.stringify([
      await Promise.all(Object.values(ids).map((i) => h.repos.inbound.getRawBody(i))),
      await Promise.all(Object.values(ids).map((i) => h.repos.inbound.findById(i))),
    ]);

  it('the default is a DRY RUN: it reports what it would change and changes nothing', async () => {
    const { h, ids } = await legacy();
    const before = await snapshot(h, ids);
    const r = await h.service.repairBodies();
    expect(r).toMatchObject({
      written: false,
      considered: 3,
      wouldChange: 1,
      alreadyNormalised: 1,
      leftAloneBadBody: 1,
    });
    // the document it cannot repair is NAMED, not just counted
    expect(r.unrepairable.map((u) => u.id)).toEqual([ids['c']]);
    expect(r.unrepairable[0]?.reason).toContain('re-fetch');
    expect(r.charsRemoved).toBeGreaterThan(8000);
    expect(await snapshot(h, ids)).toBe(before); // byte-for-byte unchanged
  });

  it('--write is required to change anything; then only the body and what derives from it change, and a second run does nothing', async () => {
    const { h, ids } = await legacy();
    const triageBefore = JSON.stringify((await h.repos.inbound.findById(ids['b'] ?? ''))?.triage);
    const r = await h.service.repairBodies({ write: true });
    expect(r).toMatchObject({ written: true, wouldChange: 1 });
    const b = await h.repos.inbound.findById(ids['b'] ?? '');
    expect(await h.repos.inbound.getRawBody(ids['b'] ?? '')).toMatch(
      /^Your registration is confirmed\./,
    );
    expect(b?.bodyTruncated).toBe(false);
    expect(b?.bodyRedacted).toContain('registration');
    expect(JSON.stringify(b?.triage)).toBe(triageBefore); // the triage result is not touched
    // the plain message and the bad one are untouched
    expect(await h.repos.inbound.getRawBody(ids['a'] ?? '')).toBe('Plain and fine.');
    expect(await h.repos.inbound.getRawBody(ids['c'] ?? '')).toBe('undefined\r\n');
    const again = await h.service.repairBodies({ write: true });
    expect(again).toMatchObject({ wouldChange: 0, alreadyNormalised: 2, leftAloneBadBody: 1 });
  });
});

/** A reply at the top of a long Outlook thread, as the real corpus holds them. */
const HISTORY = Array.from({ length: 60 }, (_, i) =>
  `From: Person ${String(i)} <p${String(i)}@people.invalid>\nSent: Monday, 3 November 2026 10:00\nTo: organiser@mug.invalid\nSubject: RE: Joint meetup\n\nEarlier message number ${String(i)} with enough words to make the thread long. `.repeat(
    3,
  ),
).join('\n\n');
const THREAD_REPLY = `Thanks, the room works for us.\n\nRui\n\n${HISTORY}`;

describe('prepareBody: split, THEN normalise, THEN cap', () => {
  it('removes all of the quoted history rather than capping it, so the body is short and not truncated', () => {
    expect(THREAD_REPLY.length).toBeGreaterThan(20_000);
    const p = prepareBody(THREAD_REPLY, 20_000);
    expect(p.text).toBe('Thanks, the room works for us.\n\nRui');
    expect(p.truncated).toBe(false);
    expect(p.full).toBe(THREAD_REPLY);
    expect(p.quotedChars).toBeGreaterThan(20_000);
    // capping FIRST would have kept 20 000 characters of history: the order is what this test pins
    expect(normaliseBody(THREAD_REPLY, 20_000).truncated).toBe(true);
  });

  it('still finds the history in a body that was already normalised and cut by the cap', () => {
    const capped = normaliseBody(THREAD_REPLY, 20_000).text;
    const p = prepareBody(capped, 20_000);
    expect(p.text).toBe('Thanks, the room works for us.\n\nRui');
    expect(p.full).toBe(capped);
  });

  it('leaves a message with no quoted history exactly as normaliseBody does', () => {
    expect(prepareBody(MARKETING, 20_000)).toEqual(normaliseBody(MARKETING, 20_000));
  });
});

describe('repair-bodies applies the quoted-history split to stored messages', () => {
  async function stored() {
    const gmail = FakeGmail.empty();
    gmail.receive(msg({ id: 'r', threadId: 't1', body: 'placeholder r' }));
    gmail.receive(msg({ id: 'p', threadId: 't2', body: 'Plain and fine.' }));
    const h = buildInboxHarness({ gmail });
    await h.service.poll({ now: NOW });
    const id = (await h.repos.inbound.findByGmailId('r'))?._id ?? '';
    const repo = h.repos.inbound as unknown as {
      legacyBody(id: string, t: string): void;
      fullBodies: Map<string, string>;
    };
    // what the real corpus holds after the first repair: normalised, then capped, and never split
    const capped = normaliseBody(THREAD_REPLY, 20_000).text;
    repo.legacyBody(id, capped);
    return { h, id, repo, capped };
  }

  it('dry run: reports the split, the characters moved out, and the five longest bodies after the run', async () => {
    const { h, id, repo, capped } = await stored();
    const r = await h.service.repairBodies();
    expect(r).toMatchObject({ written: false, split: 1, wouldChange: 1 });
    expect(r.charsMovedOut).toBe(capped.length - 'Thanks, the room works for us.\n\nRui'.length);
    expect(r.longestAfter[0]).toEqual({
      id,
      gmailId: 'r',
      length: 'Thanks, the room works for us.\n\nRui'.length,
      truncated: false,
    });
    expect(r.longestAfter.map((l) => l.gmailId)).toEqual(['r', 'p']); // 35 characters, no longer 20 000
    expect(await h.repos.inbound.getRawBody(id)).toBe(capped); // nothing written
    expect(repo.fullBodies.has(id)).toBe(false);
  });

  it('--write: bodyText is the newest message only, the uncut text goes to bodyFull, a second run splits nothing', async () => {
    const { h, id, repo, capped } = await stored();
    const r = await h.service.repairBodies({ write: true });
    expect(r).toMatchObject({ written: true, split: 1 });
    expect(await h.repos.inbound.getRawBody(id)).toBe('Thanks, the room works for us.\n\nRui');
    expect(repo.fullBodies.get(id)).toBe(capped);
    const m = await h.repos.inbound.findById(id);
    expect(m?.bodyTruncated).toBe(false);
    expect(m?.bodyRedacted).not.toMatch(/Earlier message/);
    const again = await h.service.repairBodies({ write: true });
    expect(again).toMatchObject({ split: 0, wouldChange: 0, charsMovedOut: 0 });
    expect(repo.fullBodies.get(id)).toBe(capped);
  });

  it('ingestion and repair share one pipeline: a new thread reply is split before the cap', async () => {
    const gmail = FakeGmail.empty();
    gmail.receive(msg({ id: 'n', threadId: 't9', body: THREAD_REPLY }));
    const h = buildInboxHarness({ gmail, config: { bodyMaxChars: 20_000 } });
    await h.service.poll({ now: NOW });
    const m = await h.repos.inbound.findByGmailId('n');
    expect(await h.repos.inbound.getRawBody(m?._id ?? '')).toBe(
      'Thanks, the room works for us.\n\nRui',
    );
    expect(m?.bodyTruncated).toBe(false);
    const repo = h.repos.inbound as unknown as { fullBodies: Map<string, string> };
    expect(repo.fullBodies.get(m?._id ?? '')).toBe(THREAD_REPLY);
  });
});

describe('repair-bodies keeps the truncated flag', () => {
  async function one(body: string) {
    const gmail = FakeGmail.empty();
    gmail.receive(msg({ id: 'k', threadId: 't1', body: 'placeholder' }));
    const h = buildInboxHarness({ gmail, config: { bodyMaxChars: 200 } });
    await h.service.poll({ now: NOW });
    const id = (await h.repos.inbound.findByGmailId('k'))?._id ?? '';
    (h.repos.inbound as unknown as { legacyBody(id: string, t: string): void }).legacyBody(
      id,
      body,
    );
    return { h, id };
  }

  it('a body an earlier run cut to exactly the cap stays truncated on the next run, which changes nothing', async () => {
    const { h, id } = await one('word '.repeat(100)); // 500 characters, no quoted history
    const first = await h.service.repairBodies({ write: true });
    expect(first).toMatchObject({ wouldChange: 1, wouldTruncate: 1 });
    expect(await h.repos.inbound.getRawBody(id)).toHaveLength(199); // cut, then the trailing space trimmed
    expect((await h.repos.inbound.findById(id))?.bodyTruncated).toBe(true);
    // the cut body is no longer OVER the cap; that must not read as "never cut"
    const again = await h.service.repairBodies({ write: true });
    expect(again).toMatchObject({ wouldChange: 0, alreadyNormalised: 1 });
    expect(again.longestAfter[0]?.truncated).toBe(true);
    expect((await h.repos.inbound.findById(id))?.bodyTruncated).toBe(true);
  });

  it('a body exactly at the cap is the same case', async () => {
    const { h, id } = await one('x'.repeat(250));
    await h.service.repairBodies({ write: true });
    expect(await h.repos.inbound.getRawBody(id)).toHaveLength(200);
    const again = await h.service.repairBodies({ write: true });
    expect(again).toMatchObject({ wouldChange: 0 });
    expect((await h.repos.inbound.findById(id))?.bodyTruncated).toBe(true);
  });

  it('a split clears it: the cut was in the history, and the newest message is whole', async () => {
    const { h, id } = await one(THREAD_REPLY);
    // what the corpus held: capped and flagged by an earlier normalise-only run, never split
    await h.repos.inbound.repairBody(id, {
      bodyText: normaliseBody(THREAD_REPLY, 200).text,
      bodyRedacted: 'r',
      bodySnippet: 's',
      bodyTruncated: true,
    });
    const r = await h.service.repairBodies({ write: true });
    expect(r).toMatchObject({ split: 1, wouldTruncate: 0 });
    expect(await h.repos.inbound.getRawBody(id)).toBe('Thanks, the room works for us.\n\nRui');
    expect((await h.repos.inbound.findById(id))?.bodyTruncated).toBe(false);
  });
});

describe('repair-bodies re-splits a message it has already split', () => {
  it('history a first split missed is cut on the next run; bodyFull keeps the earliest original', async () => {
    const gmail = FakeGmail.empty();
    gmail.receive(msg({ id: 'q', threadId: 't1', body: 'placeholder' }));
    const h = buildInboxHarness({ gmail });
    await h.service.poll({ now: NOW });
    const id = (await h.repos.inbound.findByGmailId('q'))?._id ?? '';
    const repo = h.repos.inbound as unknown as { fullBodies: Map<string, string> };
    // what an earlier run left: the Gmail-style quote was split off, the Outlook block under underscores was not
    const original = 'the first original, uncut';
    await h.repos.inbound.repairBody(id, {
      bodyText:
        'Thursday works.\n\nMira\n\n________________________________\nFrom: Otto <otto@example.invalid>\nSent: Thursday\nTo: Mira\nSubject: Re: Venue\n\nWould Thursday work?',
      bodyRedacted: 'r',
      bodySnippet: 's',
      bodyTruncated: false,
      bodyFull: original,
    });
    const r = await h.service.repairBodies({ write: true });
    expect(r).toMatchObject({ split: 1, wouldChange: 1 });
    expect(await h.repos.inbound.getRawBody(id)).toBe('Thursday works.\n\nMira');
    expect(repo.fullBodies.get(id)).toBe(original); // never replaced
    expect((await h.service.repairBodies({ write: true })).split).toBe(0);
  });
});
