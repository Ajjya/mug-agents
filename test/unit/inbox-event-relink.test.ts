import { describe, expect, it } from 'vitest';
import { InboxInputError } from '../../src/inbox/inbox.service.js';
import { formatRelink } from '../../src/inbox/format.js';
import { FakeGmail, type FixtureMessage } from '../support/fake-gmail.js';
import { buildInboxHarness } from '../support/inbox-harness.js';

// M4d through the real InboxService: stored mail, the event rules, no Gmail and no model.

const NOW = new Date('2026-11-30T12:00:00.000Z');

const msg = (
  over: Partial<FixtureMessage> & Pick<FixtureMessage, 'id' | 'threadId'>,
): FixtureMessage => ({
  labels: ['Label_1'],
  receivedAt: '2026-10-30T09:00:00.000Z',
  from: 'Someone <someone@people.invalid>',
  to: 'organiser@mug.invalid',
  subject: `Subject ${over.id}`,
  messageId: `<${over.id}@people.invalid>`,
  body: `Body of ${over.id}`,
  attachments: [],
  ...over,
});

async function world(...messages: FixtureMessage[]) {
  const gmail = FakeGmail.empty();
  for (const m of messages) gmail.receive(m);
  const h = buildInboxHarness({ gmail });
  await h.service.poll({ now: NOW });
  const base = { phase: 'planning' as const, coHostOrganisationIds: [], agenda: [] };
  const nov = await h.repos.events.insert({
    ...base,
    phase: 'done',
    title: 'November meetup',
    date: '2026-11-04T18:00:00.000Z',
    aliases: ['CITY - NOV 2026'],
    externalIds: ['evt-NovEmBeR123'],
  });
  const feb = await h.repos.events.insert({
    ...base,
    title: 'February meetup',
    date: '2027-02-23T18:30:00.000Z',
    aliases: ['meetup at Venue, Feb 23', 'never in any subject'],
    externalIds: ['evt-FebRuArY456'],
  });
  const smoke = await h.repos.events.insert({
    ...base,
    phase: 'cancelled',
    title: 'Smoke test',
    date: '2026-12-12T00:00:00.000Z',
    aliases: ['Smoke test meetup'],
  });
  return { h, gmail, nov, feb, smoke };
}

const stored = async (h: Awaited<ReturnType<typeof world>>['h'], id: string) =>
  await h.repos.inbound.findByGmailId(id);

describe('inbox relink: the event rules over stored mail', () => {
  it('links by alias, external id and thread; reports per rule; calls no model and no Gmail', async () => {
    const { h, gmail, nov, feb } = await world(
      msg({ id: 'a1', threadId: 't1', subject: '[New update] "CITY - NOV  2026"' }),
      msg({
        id: 'a2',
        threadId: 't1',
        subject: 'Re: logistics',
        receivedAt: '2026-10-31T09:00:00.000Z',
      }),
      msg({
        id: 'x1',
        threadId: 't2',
        body: 'https://luma.invalid/event/manage/evt-NovEmBeR123/guests',
      }),
      msg({ id: 'f1', threadId: 't3', subject: 'Re: meetup at VENUE, Feb 23' }),
      msg({ id: 'n1', threadId: 't4', subject: 'Unrelated' }),
    );
    const gmailBefore = JSON.stringify(gmail.calls);
    const modelBefore = h.model.prompts.length;

    const r = await h.service.relink();

    expect(r.events).toMatchObject({
      considered: 5,
      alreadyLinked: 0,
      byRule: { alias: 2, external_id: 1, thread: 1 },
      ambiguous: [],
      stillUnlinked: 1,
    });
    expect(await stored(h, 'a1')).toMatchObject({
      linkedEventId: nov._id,
      eventLinkedBy: 'alias',
      linkState: 'auto',
    });
    expect(await stored(h, 'a2')).toMatchObject({
      linkedEventId: nov._id,
      eventLinkedBy: 'thread',
    });
    expect(await stored(h, 'x1')).toMatchObject({
      linkedEventId: nov._id,
      eventLinkedBy: 'external_id',
    });
    expect(await stored(h, 'f1')).toMatchObject({ linkedEventId: feb._id, eventLinkedBy: 'alias' });
    expect(await stored(h, 'n1')).toMatchObject({ linkState: 'unlinked' });
    expect((await stored(h, 'n1'))?.linkedEventId).toBeUndefined();
    // An event link is not a speaker link.
    expect((await stored(h, 'a1'))?.linkedSpeakerId).toBeUndefined();
    expect(r.events.unusedAliases).toEqual([
      { eventId: feb._id, title: 'February meetup', alias: 'never in any subject' },
    ]);
    expect(JSON.stringify(gmail.calls)).toBe(gmailBefore);
    expect(h.model.prompts.length).toBe(modelBefore);
  });

  it('re-running relink changes nothing on the second pass', async () => {
    const { h } = await world(
      msg({ id: 'a1', threadId: 't1', subject: 'CITY - NOV 2026' }),
      msg({ id: 'a2', threadId: 't1', receivedAt: '2026-10-31T09:00:00.000Z' }),
      msg({ id: 'q1', threadId: 't2', subject: 'CITY - NOV 2026 / meetup at Venue, Feb 23' }),
    );
    await h.service.relink();
    const after1 = await h.repos.inbound.findRecent(100);
    const r2 = await h.service.relink();
    expect(r2.events.byRule).toEqual({ thread: 0, external_id: 0, alias: 0 });
    expect(r2.events.alreadyLinked).toBe(2);
    expect(r2.events.ambiguous).toHaveLength(1);
    expect(await h.repos.inbound.findRecent(100)).toEqual(after1);
  });

  it('platform mail goes through the event rules (it is most of the event mail), never the speaker rules', async () => {
    const { h, nov } = await world(
      msg({
        id: 'p1',
        threadId: 't1',
        from: 'Luma <noreply@luma.invalid>',
        body: 'evt-NovEmBeR123',
      }),
    );
    await h.service.setContactRole('noreply@luma.invalid', 'platform', 'test');
    const r = await h.service.relink();
    expect(r.skippedPlatform).toBe(1);
    expect(r.events.byRule.external_id).toBe(1);
    expect(await stored(h, 'p1')).toMatchObject({
      linkedEventId: nov._id,
      eventLinkedBy: 'external_id',
    });
    expect((await stored(h, 'p1'))?.linkedSpeakerId).toBeUndefined();
  });

  it('two candidate events: no link, and the message is reported with both', async () => {
    const { h, nov, feb } = await world(
      msg({ id: 'q1', threadId: 't1', subject: 'CITY - NOV 2026 moved: meetup at Venue, Feb 23' }),
    );
    const r = await h.service.relink();
    expect(r.events.ambiguous).toEqual([
      expect.objectContaining({
        subject: 'CITY - NOV 2026 moved: meetup at Venue, Feb 23',
        candidates: [
          { eventId: nov._id, title: 'November meetup', rule: 'alias' },
          { eventId: feb._id, title: 'February meetup', rule: 'alias' },
        ],
      }),
    ]);
    expect((await stored(h, 'q1'))?.linkedEventId).toBeUndefined();
    expect(formatRelink(r).join('\n')).toContain('Ambiguous');
  });

  it('a cancelled event links nothing', async () => {
    const { h } = await world(msg({ id: 's1', threadId: 't1', subject: 'Smoke test meetup' }));
    const r = await h.service.relink();
    expect(r.events.stillUnlinked).toBe(1);
    expect((await stored(h, 's1'))?.linkedEventId).toBeUndefined();
  });

  it('a dry run writes nothing and reports what it would link', async () => {
    const { h } = await world(msg({ id: 'a1', threadId: 't1', subject: 'CITY - NOV 2026' }));
    const before = await h.repos.inbound.findRecent(100);
    const r = await h.service.relink({ dryRun: true });
    expect(r.events.byRule.alias).toBe(1);
    expect(await h.repos.inbound.findRecent(100)).toEqual(before);
    expect(formatRelink(r)[0]).toMatch(/^DRY RUN/);
  });
});

describe('the stored outcome, and quoted history', () => {
  it('every message stores why it has no event (or that it has one); the dry run shows the breakdown', async () => {
    const { h } = await world(
      msg({ id: 'l1', threadId: 't1', subject: 'CITY - NOV 2026' }),
      msg({ id: 'n1', threadId: 't2', subject: 'Unrelated' }),
      msg({ id: 'q1', threadId: 't3', subject: 'CITY - NOV 2026 / meetup at Venue, Feb 23' }),
      msg({
        id: 'q2',
        threadId: 't3',
        subject: 'Re: both',
        receivedAt: '2026-10-31T09:00:00.000Z',
      }),
    );
    const dry = await h.service.relink({ dryRun: true });
    expect(dry.events.unlinkedReasons).toEqual({
      no_candidate: 1,
      ambiguous_two_events: 1,
      ambiguous_thread_mention: 1,
    });
    expect(formatRelink(dry).join('\n')).toContain(
      'no_candidate 1; ambiguous_two_events 1; ambiguous_thread_mention 1',
    );
    expect((await stored(h, 'n1'))?.eventLinkResult).toBeUndefined(); // the dry run wrote nothing

    await h.service.relink();
    expect((await stored(h, 'l1'))?.eventLinkResult).toBe('linked');
    expect((await stored(h, 'n1'))?.eventLinkResult).toBe('no_candidate');
    expect((await stored(h, 'q1'))?.eventLinkResult).toBe('ambiguous_two_events');
    expect((await stored(h, 'q2'))?.eventLinkResult).toBe('ambiguous_thread_mention');
  });

  it('a platform id only in quoted history does not link: ids are matched in the body, never bodyFull', async () => {
    const { h } = await world(
      msg({
        id: 'r1',
        threadId: 't1',
        body: 'Thanks, see you there.\n\nOn Mon, 2 Nov 2026 at 10:00, Luma <noreply@luma.invalid> wrote:\n> https://luma.invalid/event/manage/evt-NovEmBeR123/guests\n',
      }),
    );
    const s = await stored(h, 'r1');
    expect(await h.repos.inbound.getRawBody(s?._id ?? '')).not.toContain('evt-NovEmBeR123');
    const r = await h.service.relink();
    expect(r.events.byRule.external_id).toBe(0);
    expect(await stored(h, 'r1')).toMatchObject({ eventLinkResult: 'no_candidate' });
  });
});

describe('inbox link --event: the manual link (rule 1)', () => {
  it('links a message to an event with no speaker, no rule ever overwrites it, and its thread follows', async () => {
    const { h, nov } = await world(
      msg({ id: 'm1', threadId: 't1', subject: 'Invoice requested', body: 'evt-FebRuArY456' }),
      msg({
        id: 'm2',
        threadId: 't1',
        subject: 'Re: Invoice requested',
        receivedAt: '2026-10-31T09:00:00.000Z',
      }),
    );
    const m1 = await stored(h, 'm1');
    const linked = await h.service.link(m1?._id ?? '', undefined, nov._id);
    expect(linked).toMatchObject({
      linkedEventId: nov._id,
      eventLinkedBy: 'manual',
      linkState: 'confirmed_by_human',
    });
    expect(linked.linkedSpeakerId).toBeUndefined();

    const r = await h.service.relink();
    expect(r.events.manual).toBe(1);
    expect(await stored(h, 'm1')).toMatchObject({
      linkedEventId: nov._id,
      eventLinkedBy: 'manual',
    });
    expect(await stored(h, 'm2')).toMatchObject({
      linkedEventId: nov._id,
      eventLinkedBy: 'thread',
    });
    expect(r.events.ambiguous).toEqual([]);
  });

  it('a message naming the OTHER event in a manually linked thread: it and the rest of the thread stay unlinked', async () => {
    const { h, nov, feb } = await world(
      msg({ id: 'm1', threadId: 't1', subject: 'Invoice requested' }),
      msg({
        id: 'm2',
        threadId: 't1',
        subject: 'Re: Invoice requested',
        receivedAt: '2026-10-31T09:00:00.000Z',
      }),
      msg({
        id: 'm3',
        threadId: 't1',
        subject: 'Re: meetup at Venue, Feb 23',
        receivedAt: '2026-11-01T09:00:00.000Z',
      }),
    );
    await h.service.link((await stored(h, 'm1'))?._id ?? '', undefined, nov._id);
    const r = await h.service.relink();
    expect(await stored(h, 'm1')).toMatchObject({
      linkedEventId: nov._id,
      eventLinkedBy: 'manual',
    });
    for (const id of ['m2', 'm3']) expect((await stored(h, id))?.linkedEventId).toBeUndefined();
    expect(r.events.ambiguous.map((a) => a.candidates.map((c) => c.eventId))).toEqual([
      [nov._id, feb._id],
      [nov._id, feb._id],
    ]);
  });

  it('refuses an unknown or cancelled event, and --adopt-address without a speaker', async () => {
    const { h, smoke } = await world(msg({ id: 'm1', threadId: 't1' }));
    const id = (await stored(h, 'm1'))?._id ?? '';
    await expect(h.service.link(id, undefined, 'f'.repeat(24))).rejects.toBeInstanceOf(
      InboxInputError,
    );
    await expect(h.service.link(id, undefined, smoke._id)).rejects.toThrow(/cancelled/);
    const nov = (await h.repos.events.findMany()).items[0]?._id ?? '';
    await expect(h.service.link(id, undefined, nov, { adoptAddress: true })).rejects.toThrow(
      /--speaker/,
    );
    expect((await stored(h, 'm1'))?.linkedEventId).toBeUndefined();
  });
});
