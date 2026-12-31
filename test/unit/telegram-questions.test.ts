import { describe, expect, it } from 'vitest';
import type { Event } from '../../src/domain/event.schema.js';
import type { Organisation } from '../../src/domain/organisation.schema.js';
import type { NoteIntake } from '../../src/events/speaker-intake.js';
import { matchEvent } from '../../src/intake/note/event-match.js';
import { buildProposal, kindFromNote, listModeFromNote } from '../../src/intake/note/proposal.js';
import { namesClose, negationCue } from '../../src/intake/note/guards.js';
import { answer, nextQuestion, questionsFor } from '../../src/intake/note/questions.js';

const FEB = 'eeeeeeeeeeeeeeeeeeeeeee1';
const GDG = 'bbbbbbbbbbbbbbbbbbbbbbb1';
const JUG = 'bbbbbbbbbbbbbbbbbbbbbbb2';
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
const org = (id: string, name: string, aliases?: string[]): Organisation => ({
  _id: id,
  name,
  kind: 'user_group',
  contacts: [],
  history: [],
  ...(aliases ? { aliases } : {}),
  version: 1,
  createdAt: T,
  updatedAt: T,
});
const event = (over: Partial<Event> = {}): Event => ({
  _id: FEB,
  title: 'Vector search in production',
  phase: 'planning',
  date: '2027-02-23T18:30:00.000Z',
  coHostOrganisationIds: [],
  agenda: [],
  version: 5,
  createdAt: T,
  updatedAt: T,
  ...over,
});
const propose = (note: string, x: Partial<NoteIntake>, e: Event = event()) =>
  buildProposal(
    note,
    { ...NULLS, ...x },
    {
      event: e,
      venue: null,
      organisations: [org(GDG, 'GDG Lisbon'), org(JUG, 'Java User Group Lisbon', ['Lisbon JUG'])],
      speakers: [],
      timeZone: 'Europe/Lisbon',
      writtenOn: '2026-12-16',
    },
  );

describe('ask only what the note leaves open, one thing at a time', () => {
  it('an unknown organisation: create it? then, only after yes, its kind', () => {
    const p = propose('Lisbon Python is co-hosting', { co_host: 'Lisbon Python' });
    const qs = questionsFor(p.fields);
    expect(qs.map((q) => q.kind)).toEqual(['create_org', 'org_kind']);
    expect(qs[0]?.prompt).toBe(
      '"Lisbon Python" is not a stored organisation. Add it, as a co-host?',
    );
    expect(nextQuestion(p.fields, qs)).toBe(0);
    const yes = answer(p.fields, qs, 0, 'yes');
    expect(nextQuestion(yes.fields, yes.questions)).toBe(1);
    expect(yes.questions[1]?.options.map((o) => o.value)).toEqual([
      'user_group',
      'company',
      'venue',
      'sponsor',
    ]);
    const kind = answer(yes.fields, yes.questions, 1, 'user_group');
    expect(kind.fields[0]).toMatchObject({ orgKind: 'user_group', confirmed: true });
    expect(nextQuestion(kind.fields, kind.questions)).toBeUndefined();
  });

  it('No to creating it drops the field, and its kind is never asked', () => {
    const p = propose('Lisbon Python is co-hosting', { co_host: 'Lisbon Python' });
    const no = answer(p.fields, questionsFor(p.fields), 0, 'no');
    expect(no.fields[0]?.dropped).toBe(true);
    expect(nextQuestion(no.fields, no.questions)).toBeUndefined();
  });

  it('a kind the note says beside the name is not asked', () => {
    expect(kindFromNote('the Lisbon Python user group co-hosts', 'Lisbon Python')).toBe(
      'user_group',
    );
    const p = propose('the Lisbon Python user group co-hosts', { co_host: 'Lisbon Python' });
    const qs = questionsFor(p.fields);
    expect(qs.map((q) => q.kind)).toEqual(['create_org']);
    expect(answer(p.fields, qs, 0, 'yes').fields[0]).toMatchObject({
      confirmed: true,
      orgKind: 'user_group',
    });
  });

  it('a list that already holds another: joins or replaces, asked; unless the note says ("also", "instead")', () => {
    const withGdg = event({ coHostOrganisationIds: [GDG] });
    const asked = propose('Lisbon JUG is co-hosting', { co_host: 'Lisbon JUG' }, withGdg);
    const qs = questionsFor(asked.fields);
    expect(qs.map((q) => [q.kind, q.prompt])).toEqual([
      [
        'list_mode',
        "The event's co-hosts already: GDG Lisbon. Does Java User Group Lisbon join it or replace it?",
      ],
    ]);
    expect(answer(asked.fields, qs, 0, 'replace').fields[0]?.listMode).toBe('replace');
    expect(listModeFromNote('Lisbon JUG is also co-hosting')).toBe('join');
    expect(listModeFromNote('Lisbon JUG co-hosts instead of GDG')).toBe('replace');
    const said = propose('Lisbon JUG is also co-hosting', { co_host: 'Lisbon JUG' }, withGdg);
    expect(said.fields[0]?.listMode).toBe('join');
    expect(questionsFor(said.fields)).toEqual([]);
    const alone = propose('Lisbon JUG is co-hosting', { co_host: 'Lisbon JUG' });
    expect(questionsFor(alone.fields)).toEqual([]);
  });

  it('a span that reads two ways is a proposal: one tap for the first reading', () => {
    const p = propose('doors at 6:30', { start_time: '6:30' });
    const qs = questionsFor(p.fields);
    expect(qs[0]).toMatchObject({
      kind: 'choice',
      prompt: '"6:30" -> 18:30?',
      options: [
        { label: 'Yes, 18:30', value: '18:30' },
        { label: '06:30', value: '06:30' },
      ],
    });
    const other = answer(p.fields, qs, 0, '06:30');
    expect(other.fields[0]).toMatchObject({
      value: '06:30',
      confirmed: true,
      display: 'start time: 06:30',
    });
  });

  it('answering the same question twice is answering it once', () => {
    const p = propose('doors at 6:30', { start_time: '6:30' });
    const once = answer(p.fields, questionsFor(p.fields), 0, '18:30');
    const twice = answer(once.fields, once.questions, 0, '18:30');
    expect(twice).toEqual(once);
  });

  it('a month the record already agrees with is not a question and not a field', () => {
    const p = propose('the February meetup is on', { event_date: 'February' });
    expect(p.fields).toEqual([]);
    expect(p.notes.join('\n')).toContain('Already on the record: the date, 23 February');
  });
});

describe('a word inside a name is not a value of its own', () => {
  it('"Lisbon" in "Lisbon JUG" is not the city; "in Lisbon" elsewhere in the note is', () => {
    const inName = propose('Lisbon JUG co-hosting', { co_host: 'Lisbon JUG', city: 'Lisbon' });
    expect(inName.fields.some((f) => f.key === 'city')).toBe(false);
    expect(inName.notes).toContain(
      '"Lisbon" is part of the name "Lisbon JUG" here: not taken on its own.',
    );
    const both = propose('Lisbon JUG co-hosting, in Lisbon', {
      co_host: 'Lisbon JUG',
      city: 'Lisbon',
    });
    expect(both.fields.some((f) => f.key === 'city')).toBe(true);
  });
});

describe('a month alone points at an event: asked, as a proposal', () => {
  it('"February" -> the only upcoming February event', () => {
    const r = matchEvent(
      {
        note: 'the February meetup',
        month: 2,
        today: '2026-12-16',
        spans: [],
        timeZone: 'Europe/Lisbon',
      },
      [{ event: event(), names: [] }],
    );
    expect(r).toEqual({
      kind: 'ask',
      candidates: [
        {
          eventId: FEB,
          title: 'Vector search in production',
          why: 'you wrote February: 23 February is the only upcoming February event',
        },
      ],
    });
  });

  it('a past February event is not offered', () => {
    const r = matchEvent(
      {
        note: 'the February meetup',
        month: 2,
        today: '2027-03-01',
        spans: [],
        timeZone: 'Europe/Lisbon',
      },
      [{ event: event(), names: [] }],
    );
    expect(r.kind).toBe('none');
  });
});

describe('16 Dec: a value next to a negation is asked, never written silently', () => {
  it('the cue is found in the value’s own clause, outside the span; a cue inside the span is the value’s wording', () => {
    expect(negationCue('Lisbon JUG is not co-hosting February any more', 'Lisbon JUG')).toBe('not');
    expect(
      negationCue('Lisbon JUG is NOT co-hosting the February meetup, only python UG', 'python UG'),
    ).toBe('only');
    expect(negationCue('Basil dropped out of the February meetup', 'Basil')).toBe('dropped out');
    expect(negationCue('the venue is no longer NORVELA', 'NORVELA')).toBe('no longer');
    expect(negationCue('Plans fell through with Marrowby', 'Marrowby')).toBe('fell through');
    expect(negationCue('Marrowby hosts instead', 'Marrowby')).toBe('instead');
    expect(negationCue("NORVELA can't host us", 'NORVELA')).toBe("can't");
    // Another clause: not this value's.
    expect(
      negationCue('Not sure about the time, but NORVELA is the venue', 'NORVELA'),
    ).toBeUndefined();
    expect(negationCue('NORVELA is the venue. GDG is not co-hosting.', 'NORVELA')).toBeUndefined();
    // The cue is the value itself.
    expect(negationCue('no food this time', 'no food')).toBeUndefined();
    expect(negationCue('Lisbon JUG is co-hosting', 'Lisbon JUG')).toBeUndefined();
  });

  it('"Lisbon JUG is not co-hosting February any more": asked Added / No longer / Neither, never proposed', () => {
    const note = 'Lisbon JUG is not co-hosting February any more';
    const p = propose(note, { co_host: 'Lisbon JUG' }, event({ notes: 'Co-host: Lisbon JUG' }));
    expect(p.fields.map((f) => [f.key, f.heldFor])).toEqual([
      ['coHost', 'not'],
      ['notesLineRemoved', 'not'],
    ]);
    const qs = questionsFor(p.fields);
    expect(qs.map((q) => q.kind)).toEqual(['polarity']);
    expect(qs[0]?.prompt).toBe(
      'Your note says "not" near "Lisbon JUG". Is it being added, or is it no longer so?\nAdded means: co-host: Java User Group Lisbon.',
    );
    expect(qs[0]?.options.map((o) => o.label)).toEqual(['Added', 'No longer', 'Neither']);
    expect(nextQuestion(p.fields, qs)).toBe(0);

    const gone = answer(p.fields, qs, 0, 'no_longer');
    expect(gone.fields.every((f) => f.dropped === true && !f.confirmed)).toBe(true);
    expect(gone.note).toContain('Nothing was removed: a note cannot retract a fact yet');
    expect(nextQuestion(gone.fields, gone.questions)).toBeUndefined();
    expect(answer(p.fields, qs, 0, 'neither').fields.every((f) => f.dropped)).toBe(true);

    const added = answer(p.fields, qs, 0, 'added');
    expect(added.fields[0]).toMatchObject({ key: 'coHost', confirmed: true });
    expect(added.fields[0]).not.toHaveProperty('heldFor');
    // The notes-line offer made from the same words stays an offer, to tick.
    expect(added.fields[1]).toMatchObject({ key: 'notesLineRemoved', confirmed: false });
    expect(added.fields[1]).not.toHaveProperty('heldFor');
  });

  it('"Basil dropped out": the new speaker is held, not proposed', () => {
    const p = propose('Basil dropped out of the February meetup', { speaker_name: 'Basil' });
    expect(p.fields[0]).toMatchObject({ key: 'speaker', heldFor: 'dropped out' });
    expect(questionsFor(p.fields).map((q) => q.kind)).toEqual(['polarity']);
  });

  it('a held value asked Added then goes through its other questions as before', () => {
    const p = propose('only Lisbon Python is co-hosting', { co_host: 'Lisbon Python' });
    const qs = questionsFor(p.fields);
    expect(qs.map((q) => q.kind)).toEqual(['polarity', 'create_org', 'org_kind']);
    const added = answer(p.fields, qs, 0, 'added');
    expect(added.fields[0]?.confirmed).toBe(false);
    expect(nextQuestion(added.fields, added.questions)).toBe(1);
  });
});

describe('16 Dec: a name close to a stored organisation is a question, not a new record', () => {
  it('close: every specific word in the other, short forms expanded; or a typo or two', () => {
    expect(namesClose('python UG', 'Lisbon Python User Group')).toBe(true);
    expect(namesClose('Lisbon JUG', 'Java User Group Lisbon')).toBe(true);
    expect(namesClose('Marowby Harbour Lab', 'Marrowby Harbour Lab')).toBe(true);
    expect(namesClose('MongoDB User Group', 'MongoDB User Group Lisbon')).toBe(true);
    // Only the kind in common is not close.
    expect(namesClose('User Group', 'Lisbon Python User Group')).toBe(false);
    expect(namesClose('Lisbon Python', 'GDG Lisbon')).toBe(false);
    expect(namesClose('NORVELA', 'Marrowby Harbour Lab')).toBe(false);
  });

  const PY = 'bbbbbbbbbbbbbbbbbbbbbbb3';
  const withPython = (e: Event, note: string, x: Partial<NoteIntake>) =>
    buildProposal(
      note,
      { ...NULLS, ...x },
      {
        event: e,
        venue: null,
        organisations: [org(GDG, 'GDG Lisbon'), org(PY, 'Lisbon Python User Group')],
        speakers: [],
        timeZone: 'Europe/Lisbon',
        writtenOn: '2026-12-16',
      },
    );

  it('"python UG" beside Lisbon Python User Group: asked; Yes names the stored one, nothing is created', () => {
    const p = withPython(event({ coHostOrganisationIds: [GDG] }), 'python UG co-hosts', {
      co_host: 'python UG',
    });
    const qs = questionsFor(p.fields);
    expect(qs.map((q) => q.kind)).toEqual(['same_org', 'create_org', 'org_kind', 'list_mode']);
    expect(qs[0]?.prompt).toBe(
      '"python UG" is not a stored organisation, but Lisbon Python User Group is. Is it the same?',
    );
    expect(qs[0]?.options.map((o) => o.label)).toEqual([
      'Yes, Lisbon Python User Group',
      'No, a different one',
    ]);
    const same = answer(p.fields, qs, 0, PY);
    expect(same.fields[0]).toMatchObject({
      value: 'Lisbon Python User Group',
      refId: PY,
      display: 'co-host: Lisbon Python User Group (the stored organisation)',
    });
    expect(same.fields[0]).not.toHaveProperty('unknownOrg');
    // Not created, so neither asked to create nor its kind; the list question is left.
    expect(same.questions[nextQuestion(same.fields, same.questions) ?? -1]?.kind).toBe('list_mode');

    const other = answer(p.fields, qs, 0, 'new');
    expect(other.questions[nextQuestion(other.fields, other.questions) ?? -1]?.kind).toBe(
      'create_org',
    );
  });

  it('the 17:03 note, again: the stored one is already a co-host, so nothing is written; JUG is held', () => {
    const note = 'Lisbon JUG is NOT co-hosting the February meetup, only python UG';
    const p = withPython(event({ coHostOrganisationIds: [PY] }), note, { co_host: 'python UG' });
    expect(p.fields[0]).toMatchObject({ heldFor: 'only', nearOrgs: [{ id: PY, already: true }] });
    const qs = questionsFor(p.fields);
    // Its kind is in the note ("meetup"); "only" is asked, never read as Replaces.
    expect(qs.map((q) => q.kind)).toEqual(['polarity', 'same_org', 'create_org', 'list_mode']);
    const added = answer(p.fields, qs, 0, 'added');
    const same = answer(added.fields, added.questions, 1, PY);
    expect(same.fields[0]?.dropped).toBe(true);
    expect(same.note).toBe(
      '"python UG" is Lisbon Python User Group, already this event\'s co-host: nothing to write.',
    );
    expect(nextQuestion(same.fields, same.questions)).toBeUndefined();
  });
});
