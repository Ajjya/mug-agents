import { describe, expect, it } from 'vitest';
import { RunnerRefSchema, type Event, type ExpenseLine } from '../../src/domain/event.schema.js';
import type { Organisation } from '../../src/domain/organisation.schema.js';
import type { Speaker } from '../../src/domain/speaker.schema.js';
import {
  readiness,
  renderReadiness,
  position,
  wants,
  type Consumer,
  type Readiness,
} from '../../src/events/readiness.js';
import {
  activationForm,
  personName,
  renderBrief,
  type RecordContext,
  renderShow,
} from '../../src/events/record-view.js';

const EVENT_ID = 'eeeeeeeeeeeeeeeeeeeeeee1';
const SP = 'aaaaaaaaaaaaaaaaaaaaaaa1';
const NOW = new Date('2027-01-10T12:00:00Z');

function speaker(over: Partial<Speaker> = {}): Speaker {
  return {
    _id: SP,
    name: 'Perpetua Quill',
    emails: [],
    handles: { linkedin: 'https://www.linkedin.com/in/perpetua-quill/' },
    topics: [],
    links: {},
    perEvent: [{ eventId: EVENT_ID, status: 'confirmed', updatedAt: '2026-12-01T00:00:00.000Z' }],
    version: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

function event(over: Partial<Event> = {}): Event {
  return {
    _id: EVENT_ID,
    title: 'Sample meetup',
    phase: 'planning',
    date: '2027-03-02T18:00:00.000Z',
    city: 'Lisbon',
    startTime: '18:00',
    endTime: '21:00',
    capacity: { value: 60, source: { kind: 'organiser' } },
    venueOrganisationId: 'bbbbbbbbbbbbbbbbbbbbbbb1',
    venue: { mode: 'physical' },
    coHostOrganisationIds: [],
    agenda: [],
    listing: {
      description: 'An evening.',
      registrationUrl: 'https://lu.ma/sample',
      foodProvided: true,
      registrationRestricted: true,
    },
    speakers: [
      {
        speakerId: SP,
        title: 'Indexes',
        abstract: 'About indexes.',
        aboutTheAuthor: 'Tends collections.',
        language: 'English',
        durationMinutes: 30,
        photo: {
          path: 'private/events/x/photos/p.jpg',
          addedAt: '2026-12-01T00:00:00.000Z',
          source: 'sent on LinkedIn',
        },
      },
    ],
    runOfShow: [
      { kind: 'speaker', speakerId: SP, runBy: { contactId: 'ccccccccccccccccccccccc1' } },
    ],
    version: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

const venue = (address?: string): Organisation => ({
  _id: 'bbbbbbbbbbbbbbbbbbbbbbb1',
  name: 'Cogwheel Works',
  kind: 'venue',
  contacts: [],
  history: [],
  ...(address ? { address } : {}),
  version: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
});

function ctx(
  e: Event,
  opts: { address?: string; sp?: Speaker; logos?: Organisation['logos'] } = {},
): RecordContext {
  return {
    event: e,
    venue: { ...venue(opts.address), ...(opts.logos ? { logos: opts.logos } : {}) },
    coHosts: [],
    speakers: new Map([[SP, opts.sp ?? speaker()]]),
    contacts: new Map([
      [
        'ccccccccccccccccccccccc1',
        { _id: 'ccccccccccccccccccccccc1', name: 'Wendeline', role: 'coorganiser' },
      ],
    ]),
    organiser: { name: 'Org Aniser', email: 'organiser@example.invalid' },
    timeZone: 'Europe/Lisbon',
  };
}

const of = (list: Readiness[], label: string): Readiness => {
  const r = list.find((x) => x.label === label);
  if (!r) throw new Error(`no ${label} in ${list.map((x) => x.label).join(', ')}`);
  return r;
};
const blockers = (r: Readiness): string[] =>
  r.state === 'blocked' ? r.blockedBy.map((p) => p.what) : [];
const fill = (r: Readiness): string[] => (r.state === 'ready' ? r.toFill : []);
/** The one speaker's part of the speaker posts. */
const post = (list: Readiness[]): Readiness => {
  const r = of(list, 'Speaker posts').parts?.find((p) => p.label === 'Perpetua Quill');
  if (!r) throw new Error('no post part');
  return r;
};
const withoutTalkField = (e: Event, field: 'photo' | 'abstract'): Event => {
  const talk = e.speakers?.[0];
  if (!talk) throw new Error('fixture');
  const { [field]: _drop, ...rest } = talk;
  return { ...e, speakers: [rest] };
};

describe('missing: each output by its preconditions, never by a date', () => {
  it('activation form: ready with a date, a venue and a confirmed speaker; the rest is filled in while producing it', () => {
    const r = of(readiness(ctx(event()), NOW), 'Activation form');
    expect(r.state).toBe('ready');
    expect(fill(r)).toEqual(['venue address (on the organisation Cogwheel Works)']);
  });

  it('activation form: blocked by each missing precondition, each with whose work it is', () => {
    const e = event({ venue: { mode: 'tbc' }, speakers: [] });
    const { date: _d, ...noDate } = e;
    const r = of(readiness({ ...ctx(noDate), venue: null }, NOW), 'Activation form');
    expect(r.state).toBe('blocked');
    if (r.state !== 'blocked') return;
    expect(r.blockedBy.map((p) => [p.what, p.owner])).toEqual([
      ['an event date', 'you'],
      ['a venue (the record says TBC)', 'you'],
      ['at least one confirmed speaker: no speaker is on the record', 'you'],
    ]);
  });

  it('a venue only in the notes is not a venue', () => {
    const e = event({ notes: 'NORVELA offered the room' });
    const { venueOrganisationId: _v, venue: _m, ...noVenue } = e;
    const r = of(readiness({ ...ctx(noVenue), venue: null }, NOW), 'Activation form');
    expect(blockers(r)).toEqual([
      'a venue: no venue organisation is linked (the notes are free text and are never read as a venue)',
    ]);
  });

  it('a speaker on the record but not confirmed does not count', () => {
    const r = of(
      readiness(ctx(event(), { sp: speaker({ perEvent: [] }) }), NOW),
      'Activation form',
    );
    expect(blockers(r)).toEqual([
      'at least one confirmed speaker: on the record but not confirmed: Perpetua Quill (no status)',
    ]);
  });

  it('speaker posts: per speaker, needing confirmation, an abstract and a photo', () => {
    expect(post(readiness(ctx(event()), NOW)).state).toBe('ready');
    expect(blockers(post(readiness(ctx(withoutTalkField(event(), 'photo')), NOW)))).toEqual([
      'Perpetua Quill: photo',
    ]);
    expect(blockers(post(readiness(ctx(withoutTalkField(event(), 'abstract')), NOW)))).toEqual([
      'Perpetua Quill: abstract',
    ]);
    expect(blockers(post(readiness(ctx(event(), { sp: speaker({ perEvent: [] }) }), NOW)))).toEqual(
      ['Perpetua Quill confirmed for this event (status: none)'],
    );
  });

  it('a missing deck never blocks and is never late: it is something still to come', () => {
    for (const now of [NOW, new Date('2027-02-28T00:00:00Z'), new Date('2027-03-02T19:00:00Z')]) {
      const e = event();
      const [talk] = e.speakers ?? [];
      if (!talk) throw new Error('fixture');
      const full = {
        ...e,
        speakers: [{ ...talk, affiliation: 'Data Gardener at Sprocket & Co.' }],
      };
      const logo = { path: 'private/venue.png', addedAt: '2026-12-01T00:00:00.000Z' };
      const list = readiness(ctx(full, { address: 'Rua 1', logos: { venue: logo } }), now);
      expect(post(list).state).toBe('ready');
      expect(of(list, 'Event deck').state).toBe('ready');
      expect(of(list, 'Event deck').parts?.map((p) => p.state)).toEqual(['ready', 'ready']);
    }
  });

  it('the guidance date describes a position: ahead, today, passed, and after the event', () => {
    const at = (c: Consumer, iso: string): string | undefined =>
      position(c, '2027-02-23T18:30:00.000Z', 'Europe/Lisbon', new Date(iso));
    expect(at('Activation form', '2026-12-16T09:00:00Z')).toBe(
      'The form suggests 8 weeks before the event — that is 29 December, 13 days away.',
    );
    expect(at('Activation form', '2026-12-29T09:00:00Z')).toBe(
      'The form suggests 8 weeks before the event — that is today, 29 December.',
    );
    expect(at('Activation form', '2027-01-12T09:00:00Z')).toBe(
      'The form suggests 8 weeks before the event — that was 29 December; you are 6 weeks out.',
    );
    expect(at('Activation form', '2027-02-26T09:00:00Z')).toBe(
      'The form suggests 8 weeks before the event — that was 29 December; the event was 3 days ago.',
    );
    expect(at('Speaker posts', '2026-12-16T09:00:00Z')).toBe(
      'Planned from 9 February, 2 weeks before.',
    );
    expect(at('Speaker posts', '2027-02-13T09:00:00Z')).toBe(
      'Planned from 9 February, 2 weeks before; you are 10 days out.',
    );
    expect(at('Listing (Luma)', '2026-12-16T09:00:00Z')).toBe(
      'The event is 9 weeks away, on 23 February.',
    );
    expect(at('Closing form', '2027-02-25T09:00:00Z')).toBe(
      'The event was 2 days ago, on 23 February.',
    );
    expect(position('Activation form', undefined, 'Europe/Lisbon', NOW)).toBeUndefined();
  });

  it('the header names what blocks it, once, in the plural when several speakers lack it', () => {
    const c = ctx(withoutTalkField(event(), 'photo'));
    const text = renderReadiness(readiness(c, NOW), c);
    expect(text).toContain('Speaker posts: blocked on a photo');
    expect(text).toContain('Activation form: ready');
  });

  it('nothing ever says late, overdue or due, whatever the date', () => {
    for (const now of [NOW, new Date('2027-03-01T00:00:00Z'), new Date('2027-06-01T00:00:00Z')]) {
      const text = renderReadiness(readiness(ctx(event()), now), ctx(event()));
      expect(text).not.toMatch(/\blate\b|overdue|\bdue\b|too close|deadline|missed/i);
    }
  });

  it('closing form and expense report wait for the event day, then for the outcome and the receipts', () => {
    const before = readiness(ctx(event()), NOW);
    expect(blockers(of(before, 'Closing form'))).toContain('the event has happened');
    const after = readiness(ctx(event()), new Date('2027-03-03T00:00:00Z'));
    const closing = of(after, 'Closing form');
    expect(closing.state === 'blocked' ? closing.blockedBy.map((p) => p.owner) : []).toEqual([
      'you',
    ]);
    expect(blockers(of(after, 'Expense report'))).toEqual(['receipts: none on the record']);
    const pending = readiness(ctx(event()), new Date('2027-03-03T00:00:00Z'), {
      draftPending: true,
    });
    expect(blockers(of(pending, 'Expense report'))).toEqual([
      'receipts: a draft is written and waits for you to accept it',
    ]);
    const filled = event({
      outcome: { attendance: 40, wentWell: 'talks', wentBadly: 'pizza' },
      expenses: [
        {
          date: '2027-03-02',
          merchant: 'Shop',
          description: 'snacks',
          category: 'food_beverage',
          amountCents: 1000,
          currency: 'EUR',
          reimbursable: true,
          noReceiptReason: 'paid cash, no receipt issued',
        },
      ],
    });
    const { noReceiptReason: _why, ...bare } = (filled.expenses ?? [])[0] as ExpenseLine;
    const unexplained = readiness(
      ctx({ ...filled, expenses: [bare] }),
      new Date('2027-03-05T00:00:00Z'),
    );
    expect(blockers(of(unexplained, 'Expense report')).join()).toContain('have no receipt');
    expect(renderShow(ctx({ ...filled, expenses: [bare] }))).toContain('(NO RECEIPT, and');
    expect(renderShow(ctx(filled))).toContain('(no receipt: paid cash, no receipt issued)');
    const done = readiness(ctx(filled), new Date('2027-03-05T00:00:00Z'));
    expect(of(done, 'Closing form').state).toBe('ready');
    expect(of(done, 'Expense report').state).toBe('ready');
    expect(of(done, 'Expense report')).toMatchObject({
      position: 'The event was 3 days ago, on 2 March.',
    });
  });

  it('done: an output recorded as produced, speaker posts per speaker', () => {
    const e = event({
      produced: [
        { output: 'activation_form', on: '2027-01-02T00:00:00.000Z' },
        { output: 'speaker_post', speakerId: SP, on: '2027-02-20T00:00:00.000Z' },
      ],
    });
    const list = readiness(ctx(e), NOW);
    expect(of(list, 'Activation form')).toMatchObject({
      state: 'done',
      on: '2027-01-02T00:00:00.000Z',
    });
    expect(post(list).state).toBe('done');
    expect(of(list, 'Listing (Luma)').state).toBe('ready');
  });

  it('a segment run by free text is something to fill in for the MC script', () => {
    const r = of(
      readiness(
        ctx(
          event({ runOfShow: [{ kind: 'speaker', speakerId: SP, runBy: { name: 'Ottoline' } }] }),
        ),
        NOW,
      ),
      'Run of show / MC script',
    );
    expect(fill(r).some((f) => f.includes('"Ottoline" is not a contact'))).toBe(true);
  });

  it('a segment run by the organiser resolves from config: no contact, not free text', () => {
    const e = event({
      runOfShow: [{ kind: 'speaker', speakerId: SP, runBy: { organiser: true } }],
    });
    expect(RunnerRefSchema.safeParse({ organiser: true }).success).toBe(true);
    expect(RunnerRefSchema.safeParse({ organiser: true, name: 'Org' }).success).toBe(false);
    const c = ctx(e, { address: 'Rua 1' });
    expect(personName(c, { organiser: true })).toBe('Org Aniser');
    expect(fill(of(readiness(c, NOW), 'Run of show / MC script'))).toEqual([]);
    expect(personName({ ...c, organiser: {} }, { organiser: true })).toContain('ORGANISER_NAME');
  });

  it('a cancelled event: nothing is computed, before or after its day, and the text says why', () => {
    for (const now of [NOW, new Date('2027-06-01T00:00:00Z')]) {
      const c = ctx(event({ phase: 'cancelled' }));
      const list = readiness(c, now);
      expect(list).toEqual([]);
      expect(renderReadiness(list, c)).toBe('This event is cancelled: nothing is owed for it.');
    }
  });

  it('an event that is over owes only the thank-you post, the closing form and the expense report', () => {
    const labels = (e: Event, now: Date): string[] => readiness(ctx(e), now).map((r) => r.label);
    const owed = ['Thank-you post', 'Closing form', 'Expense report'];
    // Its local day has passed, whatever the phase says.
    expect(labels(event(), new Date('2027-03-03T00:00:00Z'))).toEqual(owed);
    // Marked done, even on the day.
    expect(labels(event({ phase: 'done' }), new Date('2027-03-02T22:00:00Z'))).toEqual(owed);
    // The evening itself: not over, everything is still listed.
    expect(labels(event(), new Date('2027-03-02T22:00:00Z'))).toHaveLength(9);
  });

  it('an event that is over keeps what was recorded as produced, speaker posts by speaker', () => {
    const other = 'aaaaaaaaaaaaaaaaaaaaaaa2';
    const e = event({
      phase: 'done',
      speakers: [...(event().speakers ?? []), { speakerId: other, title: 'Not posted' }],
      produced: [
        { output: 'listing', on: '2027-02-01T00:00:00.000Z' },
        { output: 'speaker_post', speakerId: SP, on: '2027-02-20T00:00:00.000Z' },
      ],
    });
    const list = readiness(ctx(e), new Date('2027-03-10T00:00:00Z'));
    expect(list.map((r) => `${r.label}: ${r.state}`)).toEqual([
      'Listing (Luma): done',
      'Speaker posts: done',
      'Thank-you post: ready',
      'Closing form: blocked',
      'Expense report: blocked',
    ]);
    expect(of(list, 'Speaker posts').parts?.map((p) => p.label)).toEqual(['Perpetua Quill']);
  });

  it('every consumer is reported', () => {
    const consumers = new Set<Consumer>(readiness(ctx(event()), NOW).map((r) => r.consumer));
    expect(consumers.size).toBe(9);
  });
});

describe('the city of an event that names none is the configured one', () => {
  const { city: _, ...none } = event();
  const cityToFill = (c: RecordContext) => {
    const r = readiness(c, NOW).find((x) => x.consumer === 'Activation form');
    return r?.state === 'ready' ? r.toFill.filter((f) => f.startsWith('city')) : r?.state;
  };
  const formCity = (c: RecordContext) =>
    activationForm(c).find((l) => l.label === 'City of the event')?.value;
  const wanted = (c: RecordContext) => wants(c, NOW).find((w) => w.key === 'city')?.consumers;

  it('the form has it, nothing asks for it, and no mail fact is waited for', () => {
    const c = { ...ctx(none), defaultCity: 'Porto' };
    expect(formCity(c)).toBe('Porto');
    expect(cityToFill(c)).toEqual([]);
    expect(wanted(c)).toEqual([]);
    expect(renderShow(c)).toContain('  city: Porto  (config EVENT_CITY)');
  });

  it("the record's own city wins", () => {
    const c = { ...ctx(event()), defaultCity: 'Porto' };
    expect(formCity(c)).toBe('Lisbon');
    expect(wanted(c)).toEqual(['Activation form']);
    expect(renderShow(c)).toContain('  city: Lisbon\n');
  });

  it('with neither, it is asked for, and both places are named', () => {
    expect(formCity(ctx(none))).toBeUndefined();
    expect(cityToFill(ctx(none))).toEqual([
      'city (on the event, or config EVENT_CITY for every event)',
    ]);
  });
});

describe('activation form and brief', () => {
  it('the activation form, in the form own order', () => {
    const lines = activationForm(ctx(event(), { address: 'Rua 1, 1000 Lisboa' }));
    expect(lines.map((l) => l.label)).toEqual([
      'Organiser full name',
      'Organiser email',
      'City of the event',
      'Event date',
      "Expected size (dictated by your venue's capacity)",
      'Collaboration with another user group or company',
      'Venue (name and address, or Virtual, or TBC)',
    ]);
    expect(lines.map((l) => l.value)).toEqual([
      'Org Aniser',
      'organiser@example.invalid',
      'Lisbon',
      '2027-03-02',
      '60',
      'No',
      'Cogwheel Works, Rua 1, 1000 Lisboa',
    ]);
  });

  it('the brief renders the speaker blocks with LinkedIn from the speaker, and nothing invented', () => {
    const b = renderBrief(ctx(event(), { address: 'Rua 1' }));
    expect(b).toContain('Speaker: Perpetua Quill');
    expect(b).toContain('LinkedIn: https://www.linkedin.com/in/perpetua-quill/');
    expect(b).toContain('Duration: 30 minutes');
    expect(b).not.toMatch(/undefined|null|\(empty\)/);
  });
});
