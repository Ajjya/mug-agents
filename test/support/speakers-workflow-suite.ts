import { describe, expect, it } from 'vitest';
import { type MessageKind, messageIdempotencyKey } from '../../src/domain/message.schema.js';
import type { SpeakerStatus } from '../../src/domain/speaker.schema.js';
import { IllegalTransitionError } from '../../src/agents/speakers/transitions.js';
import { MessageNotSendableError } from '../../src/agents/speakers/speakers.store.js';
import { allPages } from '../../src/agents/planner/plan-persistence.js';
import type { SpeakersHarness, SpeakerRepos } from './speakers-harness.js';
import { buildSpeakersHarness } from './speakers-harness.js';

/** Event day Saturday 12 December 2026. */
const EVENT_DATE = '2026-12-12T00:00:00.000Z';
export const day = (d: string): Date => new Date(`${d}T09:00:00.000Z`);

export interface Seeded {
  eventId: string;
  otherEventId: string;
  speakers: Record<string, string>;
}

/**
 * One event; speakers by name with their status for it. `contacted` speakers were at an earlier event too.
 */
export async function seed(
  repos: SpeakerRepos,
  people: {
    name: string;
    status: SpeakerStatus;
    contacted?: boolean;
  }[],
): Promise<Seeded> {
  const event = await repos.events.insert({
    title: 'MUG Sample City Winter Meetup',
    theme: 'schema design',
    phase: 'planning',
    date: EVENT_DATE,
    coHostOrganisationIds: [],
    agenda: [],
  });
  const other = await repos.events.insert({
    title: 'MUG Sample City Spring Meetup',
    phase: 'done',
    date: '2026-04-18T00:00:00.000Z',
    coHostOrganisationIds: [],
    agenda: [],
  });
  const speakers: Record<string, string> = {};
  for (const p of people) {
    const s = await repos.speakers.insert({
      name: p.name,
      emails: [`${p.name.toLowerCase().replace(/[^a-z]+/g, '.')}@speakers.invalid`],
      handles: {},
      topics: ['validation'],
      links: {},
      perEvent: [
        { eventId: event._id, status: p.status, updatedAt: '2026-09-01T00:00:00.000Z' },
        // A speaker of an earlier event too: that entry must never change.
        ...(p.contacted
          ? [
              {
                eventId: other._id,
                status: 'thanked' as const,
                updatedAt: '2026-04-19T10:00:00.000Z',
              },
            ]
          : []),
      ],
    });
    speakers[p.name] = s._id;
    if (p.contacted) {
      await repos.messages.insert({
        eventId: other._id,
        speakerId: s._id,
        kind: 'thank_you',
        channel: 'email',
        round: 1,
        subject: 'Thank you',
        body: 'Thank you for speaking.',
        facts: {},
        reason: 'earlier event',
        needsApproval: false,
        status: 'sent',
        idempotencyKey: `${other._id}:${s._id}:thank_you:1`,
        sentAt: '2026-04-19T10:00:00.000Z',
      });
    }
  }
  return { eventId: event._id, otherEventId: other._id, speakers };
}

/** A message drafted before the Speakers agent was removed: the database still has some. */
async function storedDraft(
  h: SpeakersHarness,
  s: Seeded,
  name: string,
  kind: MessageKind,
  over: { needsApproval?: boolean; status?: 'draft' | 'rejected' | 'superseded' } = {},
) {
  const speakerId = s.speakers[name] ?? '';
  return await h.repos.messages.insert({
    eventId: s.eventId,
    speakerId,
    kind,
    channel: 'email',
    round: 1,
    subject: 'About the meetup',
    body: `Hello ${name}.`,
    facts: {},
    reason: 'drafted earlier',
    needsApproval: false,
    status: 'draft',
    ...over,
    idempotencyKey: messageIdempotencyKey(s.eventId, speakerId, kind, 1),
  });
}

async function eventMessages(h: SpeakersHarness, eventId: string) {
  return await allPages((after) =>
    h.repos.messages.findByEventId(eventId, { limit: 200, ...(after ? { after } : {}) }),
  );
}

/** The fields no `speakers` command may write, as one string per collection. */
async function forbiddenFields(h: SpeakersHarness, eventId: string): Promise<string> {
  const speakers = await allPages((after) =>
    h.repos.speakers.findMany({ limit: 200, ...(after ? { after } : {}) }),
  );
  const event = await h.repos.events.findById(eventId);
  return JSON.stringify({
    speakers: speakers.map((s) => [
      s._id,
      s.name,
      s.emails,
      s.handles,
      s.preferredName,
      s.searchSummary,
      s.handle,
      s.topics,
      s.links,
      // Every other event's pipeline entry: a status write must touch only this event's.
      s.perEvent.filter((e) => e.eventId.toLowerCase() !== eventId.toLowerCase()),
    ]),
    count: speakers.length,
    event: [event?.title, event?.date, event?.venueOrganisationId, event?.agenda, event?.capacity],
  });
}

export function speakersWorkflowSuite(name: string, makeRepos: () => Promise<SpeakerRepos>): void {
  const fresh = async (): Promise<SpeakersHarness> => buildSpeakersHarness(await makeRepos());

  describe(`speakers workflow (${name})`, () => {
    it('a repeated sent repairs a half-done send, and never undoes a later status change', async () => {
      const h = await fresh();
      const s = await seed(h.repos, [
        { name: 'Wendeline Gooseberry', status: 'idea', contacted: true },
      ]);
      const sp = s.speakers['Wendeline Gooseberry'] ?? '';
      // Your own first message, written by hand and recorded: it is the only invitation there can be.
      const sent = await h.repos.messages.insert({
        eventId: s.eventId,
        speakerId: sp,
        kind: 'invitation',
        channel: 'linkedin',
        round: 1,
        subject: '(sent outside this system)',
        body: '',
        facts: {},
        reason: 'recorded as sent outside this system',
        needsApproval: false,
        status: 'sent',
        idempotencyKey: `${s.eventId}:${sp}:invitation:1`,
        sentAt: day('2026-11-01').toISOString(),
        sentBy: 'recorded:vlad',
      });
      // A crash between the two writes: the message is sent, the speaker is still idea.
      expect(await h.store.currentStatus(sp, s.eventId)).toBe('idea');
      const again = await h.service.sent(sent._id, 'vlad', day('2026-11-02'));
      expect(again.sentAt).toBe(day('2026-11-01').toISOString());
      expect(await h.store.currentStatus(sp, s.eventId)).toBe('invited');
      // Parked later by a human: a stray repeated `sent` must not move them back.
      await h.service.setStatus(sp, s.eventId, 'idea', day('2026-11-05'));
      await h.service.sent(sent._id, 'vlad', day('2026-11-06'));
      expect(await h.store.currentStatus(sp, s.eventId)).toBe('idea');
    });

    it("a status write changes only that event's entry (review finding 9)", async () => {
      const h = await fresh();
      const s = await seed(h.repos, [
        { name: 'Wendeline Gooseberry', status: 'idea', contacted: true },
      ]);
      const sp = s.speakers['Wendeline Gooseberry'] ?? '';
      const before = (await h.repos.speakers.findById(sp))?.perEvent ?? [];
      await h.service.setStatus(sp, s.eventId, 'invited', day('2026-11-01'));
      const after = (await h.repos.speakers.findById(sp))?.perEvent ?? [];
      const other = (xs: typeof before) => xs.filter((e) => e.eventId === s.otherEventId);
      expect(other(after)).toEqual(other(before));
      expect(other(after)[0]?.status).toBe('thanked');
      expect(after.find((e) => e.eventId === s.eventId)?.status).toBe('invited');
    });

    it('candidates --event: topic from the event theme, pipeline members known', async () => {
      const h = await fresh();
      const s = await seed(h.repos, [{ name: 'Wendeline Gooseberry', status: 'confirmed' }]);
      const ctx = await h.service.candidateContext(s.eventId);
      expect(ctx.topic).toBe('schema design');
      expect([...ctx.inPipeline.entries()]).toEqual([
        [s.speakers['Wendeline Gooseberry'], 'confirmed'],
      ]);
    });

    it('a send recorded outside the system: sent, no text, dated, and the speaker is invited (review item 3)', async () => {
      const h = await fresh();
      const s = await seed(h.repos, [{ name: 'Wendeline Gooseberry', status: 'idea' }]);
      const sp = s.speakers['Wendeline Gooseberry'] ?? '';
      const rec = await h.service.recordSent(
        { eventId: s.eventId, speakerId: sp, kind: 'invitation', on: '2026-11-01', by: 'vlad' },
        day('2026-11-03'),
      );
      expect(rec.created).toBe(true);
      expect(rec.message).toMatchObject({
        kind: 'invitation',
        round: 1,
        status: 'sent',
        body: '',
        sentBy: 'recorded:vlad',
        sentAt: '2026-11-01T12:00:00.000Z',
        needsApproval: false,
      });
      expect(await h.store.currentStatus(sp, s.eventId)).toBe('invited');
    });

    it('recording the same send again is a no-op, and a different day is a new round', async () => {
      const h = await fresh();
      const s = await seed(h.repos, [{ name: 'Wendeline Gooseberry', status: 'confirmed' }]);
      const sp = s.speakers['Wendeline Gooseberry'] ?? '';
      const input = {
        eventId: s.eventId,
        speakerId: sp,
        kind: 'chase_abstract' as const,
        by: 'vlad',
      };
      const a = await h.service.recordSent({ ...input, on: '2026-11-14' }, day('2026-11-15'));
      const again = await h.service.recordSent({ ...input, on: '2026-11-14' }, day('2026-11-16'));
      expect([a.created, again.created, again.message._id]).toEqual([true, false, a.message._id]);
      // An explicit round makes the natural key the check, whatever the date.
      const explicit = await h.service.recordSent(
        { ...input, on: '2026-11-20', round: 1 },
        day('2026-11-21'),
      );
      expect([explicit.created, explicit.message._id]).toEqual([false, a.message._id]);
      const second = await h.service.recordSent({ ...input, on: '2026-11-21' }, day('2026-11-22'));
      expect([second.created, second.message.round]).toEqual([true, 2]);
      expect(await eventMessages(h, s.eventId)).toHaveLength(2);
    });

    it('recording refuses: a pending draft of that kind, a future date, a speaker not in the event', async () => {
      const h = await fresh();
      const s = await seed(h.repos, [
        { name: 'Wendeline Gooseberry', status: 'confirmed', contacted: true },
      ]);
      const sp = s.speakers['Wendeline Gooseberry'] ?? '';
      const draft = await storedDraft(h, s, 'Wendeline Gooseberry', 'chase_abstract');
      const input = {
        eventId: s.eventId,
        speakerId: sp,
        kind: 'chase_abstract' as const,
        by: 'vlad',
      };
      await expect(
        h.service.recordSent({ ...input, on: '2026-11-13' }, day('2026-11-15')),
      ).rejects.toThrow(new RegExp(`speakers sent ${draft._id}`));
      await expect(
        h.service.recordSent({ ...input, kind: 'chase_bio', on: '2026-12-30' }, day('2026-11-15')),
      ).rejects.toThrow(/in the future/);
      await expect(
        h.service.recordSent({ ...input, kind: 'chase_bio', on: 'last week' }, day('2026-11-15')),
      ).rejects.toThrow(/ISO date/);
      await expect(
        h.service.recordSent(
          { ...input, speakerId: 'f'.repeat(24), on: '2026-11-13' },
          day('2026-11-15'),
        ),
      ).rejects.toThrow(/no pipeline entry/);
      expect(await eventMessages(h, s.eventId)).toHaveLength(1);
    });

    it('list hides superseded and rejected drafts unless --all (review item 6)', async () => {
      const h = await fresh();
      const s = await seed(h.repos, [
        { name: 'Ada One', status: 'declined' },
        { name: 'Bea Two', status: 'confirmed' },
        { name: 'Cy Three', status: 'idea' },
      ]);
      await storedDraft(h, s, 'Ada One', 'chase_abstract', { status: 'superseded' });
      await storedDraft(h, s, 'Bea Two', 'chase_abstract', { status: 'rejected' });
      await h.service.recordSent(
        {
          eventId: s.eventId,
          speakerId: s.speakers['Cy Three'] ?? '',
          kind: 'invitation',
          on: '2026-11-01',
          by: 'vlad',
        },
        day('2026-11-02'),
      );
      const normal = await h.service.list(s.eventId);
      expect(normal.messages.map((m) => [m.speakerName, m.kind, m.status, m.recorded])).toEqual([
        ['Cy Three', 'invitation', 'sent', true],
      ]);
      expect(normal.hidden).toBe(2);
      expect(normal.rows.find((r) => r.name === 'Cy Three')).toMatchObject({
        status: 'invited',
        lastSent: { kind: 'invitation', at: '2026-11-01T12:00:00.000Z' },
      });
      const everything = await h.service.list(s.eventId, { all: true });
      expect(everything.messages.map((m) => m.status).sort()).toEqual([
        'rejected',
        'sent',
        'superseded',
      ]);
      expect(everything.hidden).toBe(0);
      // Hiding is display only: the messages are all still stored.
      expect(await eventMessages(h, s.eventId)).toHaveLength(3);
    });

    it('an illegal status transition is refused and changes nothing', async () => {
      const h = await fresh();
      const s = await seed(h.repos, [{ name: 'Wendeline Gooseberry', status: 'idea' }]);
      const sp = s.speakers['Wendeline Gooseberry'] ?? '';
      await expect(h.service.setStatus(sp, s.eventId, 'slides_received')).rejects.toBeInstanceOf(
        IllegalTransitionError,
      );
      expect(await h.store.currentStatus(sp, s.eventId)).toBe('idea');
      expect(await h.service.setStatus(sp, s.eventId, 'invited')).toEqual({
        from: 'idea',
        to: 'invited',
      });
    });

    it('add starts a seeded speaker (no entries at all) in the pipeline: one entry, twice is still one, and list shows it', async () => {
      const h = await fresh();
      const event = await h.repos.events.insert({
        title: 'MUG Winter Meetup',
        phase: 'planning',
        date: EVENT_DATE,
        coHostOrganisationIds: [],
        agenda: [],
      });
      const sp = await h.repos.speakers.insert({
        handle: 'ana-pires',
        name: 'Ana Pires',
        emails: [],
        handles: { linkedin: 'https://linkedin.com/in/ana-pires' },
        topics: [],
        links: {},
        perEvent: [],
      });
      expect((await h.service.addToEvent(['ana-pires'], event._id)).added).toHaveLength(1);
      expect((await h.service.addToEvent([sp._id], event._id)).existed).toHaveLength(1);
      expect((await h.repos.speakers.findById(sp._id))?.perEvent).toHaveLength(1);
      expect((await h.service.list(event._id)).rows.map((r) => r.status)).toEqual(['idea']);
      expect(await h.service.setStatus(sp._id, event._id, 'invited')).toMatchObject({
        to: 'invited',
      });
      await h.service.removeFromEvent(sp._id, event._id, 'not this time');
      expect((await h.repos.speakers.findById(sp._id))?.perEvent[0]).toMatchObject({
        status: 'declined',
        statusReason: 'not this time',
      });
    });

    it('sent refuses a draft that was never approved, and records one that needed no approval', async () => {
      const h = await fresh();
      const s = await seed(h.repos, [
        { name: 'Wendeline Gooseberry', status: 'confirmed', contacted: true },
      ]);
      const waits = await storedDraft(h, s, 'Wendeline Gooseberry', 'chase_abstract', {
        needsApproval: true,
      });
      await expect(h.service.sent(waits._id, 'vlad', day('2026-11-14'))).rejects.toBeInstanceOf(
        MessageNotSendableError,
      );
      const free = await storedDraft(h, s, 'Wendeline Gooseberry', 'chase_bio');
      expect(await h.service.sent(free._id, 'vlad', day('2026-11-14'))).toMatchObject({
        status: 'sent',
        sentBy: 'vlad',
        sentAt: day('2026-11-14').toISOString(),
      });
    });

    it('a thank-you marked sent moves slides_received -> thanked (review finding 10)', async () => {
      const h = await fresh();
      const s = await seed(h.repos, [
        { name: 'Wendeline Gooseberry', status: 'slides_received', contacted: true },
      ]);
      const draft = await storedDraft(h, s, 'Wendeline Gooseberry', 'thank_you');
      await h.service.sent(draft._id, 'vlad', day('2026-12-13'));
      expect(await h.store.currentStatus(s.speakers['Wendeline Gooseberry'] ?? '', s.eventId)).toBe(
        'thanked',
      );
    });

    it('creates no speaker and alters no identity field or event date/venue/agenda', async () => {
      const h = await fresh();
      const s = await seed(h.repos, [
        { name: 'Wendeline Gooseberry', status: 'idea', contacted: true },
      ]);
      const sp = s.speakers['Wendeline Gooseberry'] ?? '';
      const before = await forbiddenFields(h, s.eventId);
      await h.service.recordSent(
        { eventId: s.eventId, speakerId: sp, kind: 'invitation', on: '2026-11-01', by: 'vlad' },
        day('2026-11-02'),
      );
      await h.service.setStatus(sp, s.eventId, 'confirmed', day('2026-11-05'));
      await h.service.removeFromEvent(sp, s.eventId, 'cannot come', day('2026-11-06'));
      expect(await forbiddenFields(h, s.eventId)).toBe(before);
    });
  });
}
