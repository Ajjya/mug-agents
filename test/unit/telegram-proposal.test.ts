import { describe, expect, it } from 'vitest';
import type { Event } from '../../src/domain/event.schema.js';
import type { Organisation } from '../../src/domain/organisation.schema.js';
import type { Speaker } from '../../src/domain/speaker.schema.js';
import type { NoteIntake } from '../../src/events/speaker-intake.js';
import { matchEvent, type MatchableEvent } from '../../src/intake/note/event-match.js';
import {
  buildProposal,
  PROSE_REFUSAL,
  type ProposalContext,
} from '../../src/intake/note/proposal.js';

const FEB = 'eeeeeeeeeeeeeeeeeeeeeee1';
const MAR = 'eeeeeeeeeeeeeeeeeeeeeee2';
const JUG = 'bbbbbbbbbbbbbbbbbbbbbbb2';
const SP = 'aaaaaaaaaaaaaaaaaaaaaaa1';
const T = '2026-12-01T00:00:00.000Z';

const NULLS: NoteIntake = {
  event_date: null,
  start_time: null,
  end_time: null,
  city: null,
  venue_name: null,
  venue_address: null,
  venue_contact_name: null,
  online: null,
  capacity: null,
  co_host: null,
  food: null,
  speaker_name: null,
  speaker_confirmed: null,
  talk_duration: null,
  talk_language: null,
  talk_title: null,
  speaker_affiliation: null,
};

function event(over: Partial<Event> = {}): Event {
  return {
    _id: FEB,
    title: 'Vector search in production',
    phase: 'planning',
    date: '2027-02-23T18:30:00.000Z',
    coHostOrganisationIds: [],
    agenda: [],
    notes: 'NORVELA offered the room\nCo-host: Lisbon JUG',
    version: 5,
    createdAt: T,
    updatedAt: T,
    ...over,
  };
}
const org = (id: string, name: string, kind: Organisation['kind']): Organisation => ({
  _id: id,
  name,
  kind,
  contacts: [],
  history: [],
  version: 1,
  createdAt: T,
  updatedAt: T,
});
const speaker = (status?: Speaker['perEvent'][number]['status']): Speaker => ({
  _id: SP,
  name: 'Perpetua Quill',
  emails: [],
  handles: {},
  topics: [],
  links: {},
  perEvent: status ? [{ eventId: FEB, status, updatedAt: T }] : [],
  version: 1,
  createdAt: T,
  updatedAt: T,
});

const ctx = (
  over: Partial<Omit<ProposalContext, 'event'>> & { event?: Event | undefined } = {},
): ProposalContext => {
  const { event: e, ...rest } = { event: event(), ...over };
  return {
    ...(e ? { event: e } : {}),
    venue: null,
    organisations: [org(JUG, 'Java User Group Lisbon', 'user_group')],
    speakers: [speaker()],
    timeZone: 'Europe/Lisbon',
    writtenOn: '2026-12-16',
    ...rest,
  };
};

describe('a proposal: each field beside the words it came from', () => {
  const NOTE =
    'Agreed with NORVELA: room for 60 people, doors at 18:30. Contact Ana Ruiz, ana.ruiz@norvela.invalid, +351 912 345 678.';

  it('the span is checked against the note; the stored value is derived from it', () => {
    const p = buildProposal(
      NOTE,
      { ...NULLS, capacity: 'room for 60 people', start_time: '18:30', venue_name: 'NORVELA' },
      ctx(),
    );
    const cap = p.fields.find((f) => f.key === 'capacity');
    expect(cap).toMatchObject({ span: 'room for 60 people', value: '60', confirmed: false });
    expect(p.fields.find((f) => f.key === 'startTime')).toMatchObject({ value: '18:30' });
    expect(p.fields.find((f) => f.key === 'venue')).toMatchObject({
      value: 'NORVELA',
      display: 'venue: NORVELA (not stored yet)',
      unknownOrg: true,
    });
  });

  it('a date span becomes a date: "23 Feb" is shown, 2027-02-23 is stored', () => {
    const note = 'Speaker set for 23 Feb, all good';
    const p = buildProposal(note, { ...NULLS, event_date: '23 Feb' }, ctx({ event: undefined }));
    expect(p.fields[0]).toMatchObject({ key: 'date', span: '23 Feb', value: '2027-02-23' });
  });

  it('a span that is not in the note as written is dropped, whatever its value', () => {
    const p = buildProposal(NOTE, { ...NULLS, capacity: 'room for 70 people' }, ctx());
    expect(p.fields).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ key: 'capacity' })]),
    );
    expect(p.notes.join('\n')).toContain('not in your note as written');
  });

  it('emails and phone numbers are proposed as facts with the note as source, beside whose they are', () => {
    const p = buildProposal(
      NOTE,
      { ...NULLS, venue_contact_name: 'Ana Ruiz', venue_name: 'NORVELA' },
      ctx(),
    );
    const details = p.fields.filter((f) => f.key === 'contactDetail');
    expect(details.map((d) => [d.value, d.about])).toEqual([
      ['ana.ruiz@norvela.invalid', 'Ana Ruiz'],
      ['+351 912 345 678', 'Ana Ruiz'],
    ]);
  });

  it('a value already on the record is not proposed again; a different one shows what it replaces', () => {
    const e = event({ capacity: { value: 60 } });
    const same = buildProposal(
      NOTE,
      { ...NULLS, capacity: 'room for 60 people' },
      ctx({ event: e }),
    );
    expect(same.fields.some((f) => f.key === 'capacity')).toBe(false);
    expect(same.notes).toContain('Already on the record: capacity 60.');
    const other = buildProposal(
      NOTE,
      { ...NULLS, capacity: 'room for 60 people' },
      ctx({ event: event({ capacity: { value: 50 } }) }),
    );
    expect(other.fields.find((f) => f.key === 'capacity')?.replaces).toBe('50');
  });

  it('an ambiguous time is proposed one way, with the other offered; one the record already has is not asked', () => {
    const p = buildProposal('doors at 6:30', { ...NULLS, start_time: '6:30' }, ctx());
    expect(p.fields[0]).toMatchObject({
      key: 'startTime',
      value: '18:30',
      alternatives: [
        { value: '18:30', display: '18:30' },
        { value: '06:30', display: '06:30' },
      ],
    });
    const known = buildProposal(
      'doors at 6:30',
      { ...NULLS, start_time: '6:30' },
      ctx({ event: event({ startTime: '18:30' }) }),
    );
    expect(known.fields).toEqual([]);
    expect(known.notes.join('\n')).toContain('Already on the record: start time 18:30');
  });

  it('prose is never proposed: a note mentioning an abstract or a bio gets the refusal', () => {
    const p = buildProposal(
      'Perpetua confirmed; her abstract is about vector indexes',
      { ...NULLS, speaker_name: 'Perpetua', speaker_confirmed: 'Perpetua confirmed' },
      ctx(),
    );
    expect(p.notes).toContain(PROSE_REFUSAL);
    expect(p.fields.map((f) => f.key)).not.toContain('abstract');
  });

  it('a speaker is confirmed only where the pipeline allows it', () => {
    const note = 'Perpetua Quill confirmed, 30 min talk';
    const x = {
      ...NULLS,
      speaker_name: 'Perpetua Quill',
      speaker_confirmed: 'Perpetua Quill confirmed',
      talk_duration: '30 min',
    };
    const invited = buildProposal(note, x, ctx({ speakers: [speaker('invited')] }));
    expect(invited.fields.map((f) => f.key)).toEqual([
      'speaker',
      'speakerConfirmed',
      'talkDuration',
    ]);
    const idea = buildProposal(note, x, ctx({ speakers: [speaker('idea')] }));
    expect(idea.fields.map((f) => f.key)).toEqual(['speaker', 'talkDuration']);
    expect(idea.notes.join('\n')).toContain('invite them first');
  });

  it('linking a venue offers to remove the notes line that held it as free text, and only that line', () => {
    const p = buildProposal(
      'The venue is NORVELA, confirmed',
      { ...NULLS, venue_name: 'NORVELA' },
      ctx(),
    );
    expect(p.fields.map((f) => [f.key, f.value])).toEqual([
      ['venue', 'NORVELA'],
      ['notesLineRemoved', 'NORVELA offered the room'],
    ]);
  });

  it('a co-host is matched by alias; an unknown one is offered for creation', () => {
    const known = buildProposal(
      'with Java User Group Lisbon',
      { ...NULLS, co_host: 'Java User Group Lisbon' },
      ctx(),
    );
    expect(known.fields[0]).toMatchObject({ key: 'coHost', refId: JUG });
    const aliased = buildProposal(
      'with Lisbon JUG',
      { ...NULLS, co_host: 'Lisbon JUG' },
      ctx({
        organisations: [
          { ...org(JUG, 'Java User Group Lisbon', 'user_group'), aliases: ['Lisbon JUG'] },
        ],
      }),
    );
    expect(aliased.fields.map((f) => [f.key, f.value])).toEqual([
      ['coHost', 'Java User Group Lisbon'],
      ['notesLineRemoved', 'Co-host: Lisbon JUG'],
    ]);
    expect(aliased.fields[0]).toMatchObject({
      key: 'coHost',
      refId: JUG,
      value: 'Java User Group Lisbon',
    });
    const unknown = buildProposal('with Lisbon JUG', { ...NULLS, co_host: 'Lisbon JUG' }, ctx());
    expect(unknown.fields[0]).toMatchObject({
      key: 'coHost',
      value: 'Lisbon JUG',
      unknownOrg: true,
    });
    expect(unknown.fields[0]?.refId).toBeUndefined();
  });
});

describe('which event: in code, with reasons', () => {
  const m = (e: Event, names: MatchableEvent['names'] = []): MatchableEvent => ({
    event: e,
    names,
  });
  const march = event({
    _id: MAR,
    title: 'MUG x GDG March',
    date: '2027-03-19T18:30:00.000Z',
    notes: undefined,
  });

  it('a name in the note that the event notes mention', () => {
    const r = matchEvent(
      { note: 'NORVELA confirmed 60', spans: ['NORVELA'], timeZone: 'Europe/Lisbon' },
      [m(event()), m(march)],
    );
    expect(r).toMatchObject({ kind: 'one', candidate: { eventId: FEB } });
    if (r.kind === 'one') expect(r.candidate.why).toContain('its notes mention "NORVELA"');
  });

  it('the date, and a speaker the event knows', () => {
    const r = matchEvent(
      { note: 'Perpetua Quill is in', day: '2027-03-19', spans: [], timeZone: 'Europe/Lisbon' },
      [m(event()), m(march, [{ kind: 'speaker', name: 'Perpetua Quill' }])],
    );
    expect(r).toMatchObject({ kind: 'one', candidate: { eventId: MAR } });
  });

  it("a tie is the organiser's choice, and nothing in common is none", () => {
    const tie = matchEvent({ note: 'Perpetua Quill is in', spans: [], timeZone: 'Europe/Lisbon' }, [
      m(event(), [{ kind: 'speaker', name: 'Perpetua Quill' }]),
      m(march, [{ kind: 'speaker', name: 'Perpetua Quill' }]),
    ]);
    expect(tie.kind).toBe('ask');
    const none = matchEvent({ note: 'room booked', spans: [], timeZone: 'Europe/Lisbon' }, [
      m(event()),
    ]);
    expect(none.kind).toBe('none');
  });

  it('a cancelled or done event never matches; a short name never matches inside a word', () => {
    const r = matchEvent(
      { note: 'NORVELA confirmed', spans: ['NORVELA'], timeZone: 'Europe/Lisbon' },
      [m(event({ phase: 'cancelled' })), m(event({ _id: MAR, phase: 'done' }))],
    );
    expect(r.kind).toBe('none');
    const word = matchEvent(
      { note: 'bananas for everyone', spans: [], timeZone: 'Europe/Lisbon' },
      [m(event(), [{ kind: 'speaker', name: 'Ana' }])],
    );
    expect(word.kind).toBe('none');
  });
});
