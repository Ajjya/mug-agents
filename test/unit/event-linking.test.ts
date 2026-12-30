import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  bodyHasToken,
  identifierConflicts,
  normaliseForMatch,
  subjectHasAlias,
} from '../../src/domain/event-identity.js';
import { EventInputSchema } from '../../src/domain/event.schema.js';
import { EventAdmin, EventAdminError } from '../../src/events/event-admin.js';
import {
  type EventLinkMessage,
  type LinkableEvent,
  planEventLinks,
} from '../../src/inbox/event-linking.js';
import { FIXTURE_WRITES, InMemoryEventsRepository } from '../support/in-memory.repositories.js';

// Fictional events and mail, after the real shapes (a Luma evt- id, a monday.com pulse id, a double-spaced subject).
const NOV: LinkableEvent = {
  _id: 'a'.repeat(24),
  title: 'November meetup',
  phase: 'done',
  aliases: ['CITY - NOV 2026', 'Group x JUG NOV 2026'],
  externalIds: ['evt-NovEmBeR123', '12345678901'],
};
const FEB: LinkableEvent = {
  _id: 'b'.repeat(24),
  title: 'February meetup',
  phase: 'planning',
  aliases: ['meetup at Venue, Feb 23'],
  externalIds: ['evt-FebRuArY456'],
};

let n = 0;
const m = (over: Partial<EventLinkMessage> = {}): EventLinkMessage => ({
  id: `m${String(++n)}`,
  threadId: `t${String(n)}`,
  subject: 'Hello',
  body: 'Nothing to see',
  ...over,
});
const decide = (messages: EventLinkMessage[], events = [NOV, FEB]) =>
  planEventLinks(messages, events).decisions;

describe('matching: exact, in code', () => {
  it('an alias is a whole substring of the subject, case ignored, runs of whitespace collapsed on both sides', () => {
    expect(subjectHasAlias('[New mention] "CITY - NOV  2026" - @Ana', 'city - nov 2026')).toBe(
      true,
    );
    expect(subjectHasAlias('Re:  city -\tnov 2026', 'CITY - NOV 2026')).toBe(true);
    expect(normaliseForMatch('  A\n B  ')).toBe('a b');
    // Not tokenised, not fuzzy: one character off is no match.
    expect(subjectHasAlias('CITY - NOV 2025', 'CITY - NOV 2026')).toBe(false);
    expect(subjectHasAlias('CITY NOV 2026', 'CITY - NOV 2026')).toBe(false);
  });

  it('an external id is a bare token in the body: not inside a longer id, wherever it sits in a URL', () => {
    expect(
      bodyHasToken('https://luma.example/event/manage/evt-NovEmBeR123/guests', 'evt-NovEmBeR123'),
    ).toBe(true);
    expect(bodyHasToken('boards/1/pulses/12345678901&utm_term=pulse', '12345678901')).toBe(true);
    expect(bodyHasToken('pulses/112345678901', '12345678901')).toBe(false);
    expect(bodyHasToken('evt-NovEmBeR1234', 'evt-NovEmBeR123')).toBe(false);
    expect(bodyHasToken('evt-november123', 'evt-NovEmBeR123')).toBe(false); // platform ids are case-sensitive
  });
});

describe('the rules, one at a time', () => {
  it('rule 3: an external id in the body links', () => {
    const x = m({ body: 'see https://luma.example/e/evt-FebRuArY456' });
    expect(decide([x]).get(x.id)).toEqual({ kind: 'link', eventId: FEB._id, rule: 'external_id' });
  });

  it('rule 4: an alias in the subject links', () => {
    const x = m({ subject: 'Re: meetup at venue, feb 23' });
    expect(decide([x]).get(x.id)).toEqual({ kind: 'link', eventId: FEB._id, rule: 'alias' });
  });

  it('an alias in the BODY does not link (aliases are for subjects), nor does an id in the subject', () => {
    const a = m({ body: 'about the meetup at Venue, Feb 23' });
    const b = m({ subject: 'evt-FebRuArY456' });
    const d = decide([a, b]);
    expect(d.get(a.id)).toEqual({ kind: 'none', reason: 'no_candidate' });
    expect(d.get(b.id)).toEqual({ kind: 'none', reason: 'no_candidate' });
  });

  it('rule 2: thread inheritance passes the event on with no speaker anywhere', () => {
    const first = m({ threadId: 'T', subject: 'CITY - NOV 2026' });
    const reply = m({ threadId: 'T', subject: 'Re: quick question' });
    const d = decide([first, reply]);
    expect(d.get(first.id)).toMatchObject({ kind: 'link', rule: 'alias' });
    expect(d.get(reply.id)).toEqual({ kind: 'link', eventId: NOV._id, rule: 'thread' });
  });

  it('rule 2 also inherits from a message already linked (by hand or earlier)', () => {
    const linked = m({ threadId: 'T', linkedEventId: FEB._id, eventLinkedBy: 'manual' });
    const reply = m({ threadId: 'T' });
    expect(decide([linked, reply]).get(reply.id)).toEqual({
      kind: 'link',
      eventId: FEB._id,
      rule: 'thread',
    });
  });

  it('rule 5: nothing speaks, no link: a normal outcome', () => {
    const x = m();
    expect(decide([x]).get(x.id)).toEqual({ kind: 'none', reason: 'no_candidate' });
  });

  it('a cancelled event is ignored: its aliases link nothing', () => {
    const x = m({ subject: 'CITY - NOV 2026' });
    expect(decide([x], [{ ...NOV, phase: 'cancelled' }, FEB]).get(x.id)).toEqual({
      kind: 'none',
      reason: 'no_candidate',
    });
  });
});

describe('precedence, and two candidates means no link', () => {
  it('rule 1: a manual link is never overwritten, whatever the subject, body or thread say', () => {
    const manual = m({
      threadId: 'T',
      subject: 'CITY - NOV 2026',
      body: 'evt-NovEmBeR123',
      linkedEventId: FEB._id,
      eventLinkedBy: 'manual',
    });
    const other = m({ threadId: 'T', linkedEventId: NOV._id, eventLinkedBy: 'alias' });
    expect(decide([manual, other]).get(manual.id)).toEqual({
      kind: 'kept',
      eventId: FEB._id,
      manual: true,
    });
  });

  it('an alias of each event in one subject: ambiguous, both reported', () => {
    const x = m({ subject: 'CITY - NOV 2026 moved to: meetup at Venue, Feb 23' });
    expect(decide([x]).get(x.id)).toEqual({
      kind: 'ambiguous',
      reason: 'ambiguous_two_events',
      candidates: [
        { eventId: NOV._id, rule: 'alias' },
        { eventId: FEB._id, rule: 'alias' },
      ],
    });
  });

  it('an external id saying one event and an alias the other: ambiguous, not "first match wins"', () => {
    const x = m({ subject: 'CITY - NOV 2026', body: 'evt-FebRuArY456' });
    expect(decide([x]).get(x.id)).toMatchObject({ kind: 'ambiguous' });
  });

  it('id and alias agreeing is one candidate, reported as the stronger rule (external id)', () => {
    const x = m({ subject: 'CITY - NOV 2026', body: 'evt-NovEmBeR123' });
    expect(decide([x]).get(x.id)).toEqual({ kind: 'link', eventId: NOV._id, rule: 'external_id' });
  });

  it('a thread whose linked messages disagree passes nothing on: the rest of it is ambiguous', () => {
    const a = m({ threadId: 'T', linkedEventId: NOV._id });
    const b = m({ threadId: 'T', linkedEventId: FEB._id });
    const c = m({ threadId: 'T' });
    expect(decide([a, b, c]).get(c.id)).toEqual({
      kind: 'ambiguous',
      reason: 'ambiguous_thread_mention',
      candidates: [
        { eventId: NOV._id, rule: 'thread' },
        { eventId: FEB._id, rule: 'thread' },
      ],
    });
  });

  it('a message whose own alias contradicts its thread: no link, both candidates named', () => {
    const linked = m({ threadId: 'T', linkedEventId: NOV._id });
    const x = m({ threadId: 'T', subject: 'Re: meetup at Venue, Feb 23' });
    expect(decide([linked, x]).get(x.id)).toEqual({
      kind: 'ambiguous',
      reason: 'ambiguous_thread_mention',
      candidates: [
        { eventId: NOV._id, rule: 'thread' },
        { eventId: FEB._id, rule: 'alias' },
      ],
    });
  });

  it('no message is ever linked to two events', () => {
    const msgs = [
      m({ threadId: 'T', subject: 'CITY - NOV 2026' }),
      m({ threadId: 'T', subject: 'meetup at Venue, Feb 23' }),
      m({ threadId: 'T' }),
      m({ subject: 'Group x JUG NOV 2026', body: 'evt-FebRuArY456' }),
    ];
    for (const d of decide(msgs).values()) {
      expect(['ambiguous', 'none']).toContain(d.kind);
    }
  });
});

describe('re-running is a no-op', () => {
  it('applying the plan and planning again keeps every link and adds none', () => {
    const msgs = [
      m({ threadId: 'T', subject: 'CITY - NOV 2026' }),
      m({ threadId: 'T' }),
      m({ body: 'pulses/12345678901' }),
      m({ subject: 'meetup at Venue, Feb 23 and CITY - NOV 2026' }),
      m(),
    ];
    const first = decide(msgs);
    const applied = msgs.map((x) => {
      const d = first.get(x.id);
      return d?.kind === 'link' ? { ...x, linkedEventId: d.eventId, eventLinkedBy: d.rule } : x;
    });
    const second = decide(applied);
    for (const x of applied) {
      const d = second.get(x.id);
      if (x.linkedEventId)
        expect(d).toEqual({ kind: 'kept', eventId: x.linkedEventId, manual: false });
      else expect(d).toEqual(first.get(x.id));
    }
  });
});

describe('writing aliases and external ids', () => {
  const event = (title: string) => ({
    title,
    phase: 'planning' as const,
    date: '2027-02-23T18:30:00.000Z',
    coHostOrganisationIds: [],
    agenda: [],
  });

  it('a 7-character alias is refused by the schema; 8 is accepted', () => {
    const { aliases, externalIds } = EventInputSchema.shape;
    expect(aliases.safeParse(['1234567']).success).toBe(false);
    expect(aliases.safeParse(['12345678']).success).toBe(true);
    expect(aliases.safeParse(['  1234567  ']).success).toBe(false); // trimmed first
    expect(externalIds.safeParse(['evt-123']).success).toBe(false);
  });

  it('the same alias (whitespace and case aside) on two events is a conflict naming both', () => {
    expect(
      identifierConflicts([
        { _id: 'e1', aliases: ['CITY - NOV  2026'] },
        { _id: 'e2', aliases: ['city - nov 2026'] },
      ]),
    ).toEqual([{ kind: 'alias', value: 'CITY - NOV  2026', ownerIds: ['e1', 'e2'] }]);
  });

  it('EventAdmin: the whole write fails, naming both events, and nothing is written', async () => {
    const repo = new InMemoryEventsRepository(FIXTURE_WRITES);
    const admin = new EventAdmin(repo, 'Europe/Lisbon');
    const a = await repo.insert({ ...event('November meetup'), aliases: ['CITY - NOV 2026'] });
    const b = await repo.insert(event('February meetup'));
    const err = await admin
      .editIdentifiers(b._id, { addAliases: ['Fine alias here', 'city - nov  2026'] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EventAdminError);
    expect((err as Error).message).toContain(a._id);
    expect((err as Error).message).toContain(b._id);
    expect((err as Error).message).toContain('November meetup');
    expect((await repo.findById(b._id))?.aliases).toBeUndefined();
  });

  it('EventAdmin: a 7-character alias refuses the whole edit', async () => {
    const repo = new InMemoryEventsRepository(FIXTURE_WRITES);
    const b = await repo.insert(event('February meetup'));
    await expect(
      new EventAdmin(repo, 'Europe/Lisbon').editIdentifiers(b._id, {
        addAliases: ['A fine one', 'Too shrt'.slice(0, 7)],
      }),
    ).rejects.toThrow(/too loose/);
    expect((await repo.findById(b._id))?.aliases).toBeUndefined();
  });

  it('EventAdmin: an alias that matches no mail yet is accepted; add and remove in one write', async () => {
    const repo = new InMemoryEventsRepository(FIXTURE_WRITES);
    const admin = new EventAdmin(repo, 'Europe/Lisbon');
    const b = await repo.insert({ ...event('February meetup'), aliases: ['old alias here'] });
    const after = await admin.editIdentifiers(b._id, {
      addAliases: ['FEB 2027 meetup'],
      removeAliases: ['old alias here'],
      addExternalIds: ['evt-FebRuArY456'],
    });
    expect(after.aliases).toEqual(['FEB 2027 meetup']);
    expect(after.externalIds).toEqual(['evt-FebRuArY456']);
  });

  it('EventAdmin.create: refuses a second event with the same title on the same local day, naming the first', async () => {
    const repo = new InMemoryEventsRepository(FIXTURE_WRITES);
    const admin = new EventAdmin(repo, 'Europe/Lisbon');
    const on = (title: string, date?: string) => {
      const { date: _drop, ...rest } = event(title);
      return { ...rest, ...(date ? { date } : {}) };
    };
    const first = await admin.create(on('Summer meetup', '2027-07-06T18:00:00.000Z'));
    // Lisbon midnight on 6 July is 5 July in UTC: the same local day. Case and spaces are ignored.
    const err = await admin
      .create(on('summer  MEETUP', '2027-07-05T23:00:00.000Z'))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EventAdminError);
    expect((err as Error).message).toContain(first._id);
    expect((err as Error).message).toContain('2027-07-06');
    // With no date to compare, the title alone decides.
    await expect(admin.create(on('Summer meetup'))).rejects.toThrow(/already exists/);
    expect(await admin.list()).toHaveLength(1);
    // Another day or another title is another event; a cancelled one no longer counts.
    await admin.create(on('Summer meetup', '2027-07-07T18:00:00.000Z'));
    await admin.create(on('Autumn meetup', '2027-07-06T18:00:00.000Z'));
    await admin.cancel(first._id, 'moved');
    await admin.create(on('Summer meetup', '2027-07-06T18:00:00.000Z'));
    expect(await admin.list()).toHaveLength(4);
  });

  it('EventAdmin.create: stores a valid event with ids and an ISO date; refuses an alias another event has', async () => {
    const repo = new InMemoryEventsRepository(FIXTURE_WRITES);
    const admin = new EventAdmin(repo, 'Europe/Lisbon');
    const created = await admin.create({
      ...event('November meetup'),
      phase: 'done',
      date: '2026-11-04T18:00:00.000Z',
      venueOrganisationId: 'c'.repeat(24),
      coHostOrganisationIds: ['d'.repeat(24)],
      aliases: ['CITY - NOV 2026'],
    });
    expect(await repo.findById(created._id)).toMatchObject({
      date: '2026-11-04T18:00:00.000Z',
      venueOrganisationId: 'c'.repeat(24),
      coHostOrganisationIds: ['d'.repeat(24)],
    });
    await expect(
      admin.create({ ...event('Other'), aliases: ['city - nov  2026'] }),
    ).rejects.toThrow(/would be on/);
    await expect(admin.create({ ...event('Bad'), date: 'not a date' })).rejects.toBeInstanceOf(
      EventAdminError,
    );
    expect(await repo.count()).toBe(1);
  });

  it('EventAdmin.cancel: phase cancelled, reason kept in notes, never a delete', async () => {
    const repo = new InMemoryEventsRepository(FIXTURE_WRITES);
    const e = await repo.insert(event('Smoke test'));
    const { after } = await new EventAdmin(repo, 'Europe/Lisbon').cancel(
      e._id,
      'duplicate smoke test',
      new Date('2026-12-10T00:00:00Z'),
    );
    expect(after.phase).toBe('cancelled');
    expect(after.notes).toBe('Cancelled 2026-12-10 (was planning): duplicate smoke test');
    expect(await repo.count()).toBe(1);
  });
});

describe('no model anywhere in the event-linking path', () => {
  it('the linking, matching and event-admin sources import nothing from the model layer', () => {
    for (const f of [
      'src/inbox/event-linking.ts',
      'src/domain/event-identity.ts',
      'src/events/event-admin.ts',
    ]) {
      const code = readFileSync(f, 'utf8');
      expect(code, f).not.toMatch(/from '[^']*\/llm\//);
      expect(code, f).not.toMatch(/triage|callStructured|Triager|provider/i);
    }
  });
});
