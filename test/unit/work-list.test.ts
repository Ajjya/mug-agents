import { describe, expect, it } from 'vitest';
import type { Event } from '../../src/domain/event.schema.js';
import type { SpeakerStatus } from '../../src/domain/speaker.schema.js';
import type { RecordContext } from '../../src/events/record-view.js';
import {
  comparedWith,
  eventWork,
  MADE,
  remember,
  renderWork,
  workList,
  type ListMemory,
} from '../../src/events/work-list.js';
import { speakerInput } from '../support/fixtures.js';

/** The organiser's list in the morning report: complete, by whose turn it is, and carrying nothing from the record. */

const ID = 'e'.repeat(24);
const VENUE = 'b'.repeat(24);
const [ANA, BEA] = ['a'.repeat(24), 'c'.repeat(24)] as const;
const NOW = new Date('2026-12-31T09:00:00Z');
const STAMP = {
  version: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};
const SECRETS = [
  'Secret Meetup',
  'Ana Ferreira',
  'Bea Two',
  'NORVELA',
  'Rua 1',
  'About indexes',
  'https://',
];

function ctx(
  over: Partial<Event> = {},
  o: { status?: SpeakerStatus; files?: RecordContext['missingFiles'] } = {},
): RecordContext {
  const status = o.status ?? 'confirmed';
  const person = (_id: string, name: string) => ({
    ...speakerInput({ name, perEvent: [{ eventId: ID, status, updatedAt: STAMP.updatedAt }] }),
    ...STAMP,
    _id,
  });
  return {
    event: {
      _id: ID,
      ...STAMP,
      title: 'Secret Meetup',
      phase: 'planning',
      date: '2027-02-23T18:30:00.000Z',
      startTime: '18:30',
      endTime: '21:00',
      coHostOrganisationIds: [],
      agenda: [],
      speakers: [{ speakerId: ANA, title: 'Indexes' }, { speakerId: BEA }],
      ...over,
    },
    venue: {
      _id: VENUE,
      ...STAMP,
      name: 'NORVELA',
      address: 'Rua 1',
      kind: 'venue',
      contacts: [],
      history: [],
    },
    coHosts: [],
    speakers: new Map([
      [ANA, person(ANA, 'Ana Ferreira')],
      [BEA, person(BEA, 'Bea Two')],
    ]),
    contacts: new Map(),
    organiser: { name: 'Organiser' },
    timeZone: 'Europe/Lisbon',
    missingFiles: o.files ?? [],
  };
}
const text = (c: RecordContext, now = NOW): string => {
  const w = eventWork(c, now);
  return renderWork(w ? [w] : [], undefined).join('\n');
};

describe('one event', () => {
  it('three sections by whose turn it is; the deck, which the daily run builds, is in none while ready', () => {
    const t = text(ctx());
    expect(t).toContain(
      [
        '23 February, in 7 weeks',
        'Can be done now',
        '  • activation form: by hand, from npm run event -- show; submitted 8 weeks ahead; the event is in 7 weeks',
        '  • Luma page: in a chat',
        '  • announcement: in a chat; its registration link comes from the Luma page',
        'Waiting on you',
        '  • abstracts: 2 outputs behind this',
      ].join('\n'),
    );
    expect(t).toContain('Waiting on the event\n  • thank-you post, closing form, expense report');
    expect(t).not.toContain('event deck');
  });

  it('what nothing produces is not something to do, and nothing is asked for its sake', () => {
    // Every output has a way today: one is without it for this test.
    const way = MADE['Run of show / MC script'];
    MADE['Run of show / MC script'] = { way: 'nothing yet', how: 'nothing produces it yet' };
    try {
      expect(text(ctx())).not.toMatch(/MC script|• a run of show/);
      const t = text(ctx({ runOfShow: [{ kind: 'opening' }] }));
      expect(t).toMatch(/Ready, and nothing produces it yet\n {2}• MC script$/);
      expect(t.split('Waiting on you')[0]).not.toContain('MC script');
    } finally {
      MADE['Run of show / MC script'] = way;
    }
  });

  it('the MC script: a run of show is asked for, then a chat writes it, then it is there to read from', () => {
    expect(text(ctx())).toContain('• a run of show: 1 output behind this');
    const ros = { runOfShow: [{ kind: 'opening' as const }] };
    expect(text(ctx(ros))).toContain('• MC script: in a chat');
    const script = {
      output: 'mc_script' as const,
      at: '2026-12-15T10:00:00.000Z',
      text: 'private/x.md',
    };
    expect(text(ctx({ ...ros, handovers: [script] }))).toContain(
      '• MC script: written, to read from on the evening',
    );
  });

  it('every line of what can be done says how', () => {
    for (const w of eventWork(ctx(), NOW)?.now ?? [])
      expect(w.text).toMatch(/: (in a chat|by hand|with npm run|written, to publish)/);
  });

  it('carries no title, name, address or link, whatever is missing', () => {
    for (const status of ['confirmed', 'invited'] as const)
      for (const c of [ctx({}, { status }), ctx({ speakers: [] }), ctx({ date: undefined })])
        for (const s of SECRETS) expect(text(c)).not.toContain(s);
  });

  it('one missing thing is one line, with how many outputs are behind it', () => {
    expect(text(ctx({ speakers: [] }))).toMatch(/• a confirmed speaker: [45] outputs behind this/);
  });

  it('a file for this Mac is asked for before the event; the outcome and the receipts are not', () => {
    const need = {
      short: 'your signature',
      what: 'private/signature.png: x',
      owner: 'you' as const,
    };
    const t = text(ctx({}, { files: [{ output: 'Expense report', need }] }));
    expect(t).toContain('• your signature: 1 output behind this');
    expect(t).not.toMatch(/outcome|receipts/);
  });

  it('a text that was written is still to publish; one that is out is gone from the list', () => {
    const post = {
      output: 'announcement' as const,
      at: '2026-12-30T00:00:00.000Z',
      text: 'private/x.md',
    };
    expect(text(ctx({ handovers: [post] }))).toContain('• announcement: written, to publish');
    const out = { output: 'announcement' as const, on: '2026-12-30', url: 'https://x.example/1' };
    expect(text(ctx({ produced: [out] }))).not.toContain('announcement');
  });

  it('the published Luma page gives the announcement its link', () => {
    const page = { output: 'listing' as const, on: '2026-12-30', url: 'https://luma.example/1' };
    expect(text(ctx({ produced: [page] }))).toContain('  • announcement: in a chat\n');
  });

  it('after the event: its date alone, and what is owed is yours', () => {
    const t = text(ctx({ date: '2026-03-19T18:30:00.000Z' }));
    expect(t.split('\n')).toEqual([
      '19 March',
      'Can be done now',
      '  • thank-you post: in a chat',
      'Waiting on you',
      '  • the outcome: 1 output behind this',
      '  • receipts: 1 output behind this',
    ]);
    expect(text(ctx({ date: '2025-03-19T18:30:00.000Z' }))).toMatch(/^19 March 2025\n/);
  });

  it('nothing judges: no such word at any distance from the event, before or after', () => {
    for (const day of [
      '2025-01-10',
      '2026-12-24',
      '2026-12-30',
      '2026-12-31',
      '2027-01-02',
      '2027-02-23',
    ])
      for (const now of [NOW, new Date('2026-12-31T23:00:00Z')])
        expect(text(ctx({ date: `${day}T18:30:00.000Z` }), now)).not.toMatch(
          /\b(due|late|overdue|still|ago|already|yet|remind\w*|deadline)\b/i,
        );
  });

  it('a cancelled event is not on it', () => {
    expect(eventWork(ctx({ phase: 'cancelled' }), NOW)).toBeUndefined();
  });
});

describe('across events, and across days', () => {
  it('those to come by date, then the undated, then those that are over by their own date', async () => {
    const dates = ['2026-11-04', undefined, '2027-04-06', '2026-03-19', '2027-02-23'];
    const list = await workList({
      events: () =>
        Promise.resolve(
          dates.map((d) => ctx({ date: d ? `${d}T18:30:00.000Z` : undefined }).event),
        ),
      context: (e) => Promise.resolve(ctx(e)),
      receipts: () => ({ draftPending: false }),
      now: NOW,
    });
    expect(list.map((w) => w.day)).toEqual([
      '2027-02-23',
      '2027-04-06',
      null,
      '2026-03-19',
      '2026-11-04',
    ]);
  });

  it('new is what was not there on the last earlier day; a line there for a week is like any other', () => {
    const work = (c: RecordContext) => {
      const w = eventWork(c, NOW);
      return w ? [w] : [];
    };
    const one = ctx({ speakers: [{ speakerId: ANA }] });
    let m: ListMemory | undefined = remember(undefined, '2026-12-23', work(one));
    expect(comparedWith(m, '2026-12-23')).toBeUndefined();
    m = remember(m, '2026-12-30', work(one));
    expect(renderWork(work(one), comparedWith(m, '2026-12-31')).join()).not.toContain('(new)');
    // One more speaker without an abstract: the line that says so is new, and only that kind of line.
    const lines = renderWork(work(ctx()), comparedWith(m, '2026-12-31'));
    expect(lines.find((l) => l.includes('abstracts'))).toMatch(/ \(new\)$/);
    expect(lines.find((l) => l.includes('Luma page'))).not.toContain('(new)');
    expect(JSON.stringify(m)).not.toMatch(/Ana|Secret|NORVELA/);
  });
});
