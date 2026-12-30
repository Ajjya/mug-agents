import { describe, expect, it } from 'vitest';
import type { ProposedField } from '../../src/domain/telegram.schema.js';
import { EventAdmin } from '../../src/events/event-admin.js';
import { applyNote, PartialWriteError, type NoteToApply } from '../../src/intake/note/apply.js';
import {
  FIXTURE_WRITES,
  InMemoryEventsRepository,
  InMemoryOrganisationsRepository,
  InMemorySpeakersRepository,
} from '../support/in-memory.repositories.js';

const T = '2026-12-16T10:00:00.000Z';
const NOTE_ID = 'cccccccccccccccccccccccc';

async function setup() {
  const events = new InMemoryEventsRepository(FIXTURE_WRITES);
  const organisations = new InMemoryOrganisationsRepository(FIXTURE_WRITES);
  const speakers = new InMemorySpeakersRepository(FIXTURE_WRITES);
  const admin = new EventAdmin(events, 'Europe/Lisbon');
  const e = await admin.create({
    title: 'Vector search in production',
    phase: 'planning',
    date: '2027-02-23T18:30:00.000Z',
    startTime: '18:30',
    coHostOrganisationIds: [],
    agenda: [],
  });
  const deps = {
    admin,
    organisations,
    speakers,
    timeZone: 'Europe/Lisbon',
    now: () => new Date(T),
  };
  return { admin, organisations, speakers, e, deps };
}

const f = (
  over: Partial<ProposedField> & Pick<ProposedField, 'key' | 'span' | 'value'>,
): ProposedField => ({
  display: over.key,
  confirmed: true,
  ...over,
});
const note = (eventId: string, version: number, fields: ProposedField[]): NoteToApply => ({
  _id: NOTE_ID,
  eventId,
  baseVersion: version,
  surface: 'telegram',
  payload: { kind: 'note', text: 'note', receivedAt: T, candidates: [], fields, notes: [] },
});

describe('applyNote: the confirmed fields, through the validated paths', () => {
  it('a new venue organisation, its address and contact; the event points at it', async () => {
    const s = await setup();
    const r = await applyNote(
      note(s.e._id, s.e.version, [
        f({ key: 'venue', span: 'NORVELA', value: 'NORVELA' }),
        f({ key: 'venueAddress', span: 'Rua Augusta 1', value: 'Rua Augusta 1' }),
        f({ key: 'venueContactName', span: 'Ana Ruiz', value: 'Ana Ruiz' }),
        f({
          key: 'contactDetail',
          span: 'ana@norvela.invalid',
          value: 'ana@norvela.invalid',
          about: 'Ana Ruiz',
        }),
        f({
          key: 'contactDetail',
          span: '+351 912 345 678',
          value: '+351 912 345 678',
          about: 'Ana Ruiz',
        }),
        f({ key: 'capacity', span: 'unconfirmed 99', value: '99', confirmed: false }),
      ]),
      s.deps,
    );
    const org = await s.organisations.findById(r.event.venueOrganisationId ?? '');
    expect(org).toMatchObject({ name: 'NORVELA', kind: 'venue', address: 'Rua Augusta 1' });
    expect(org?.contacts).toEqual([{ name: 'Ana Ruiz', role: 'venue contact' }]);
    expect(r.event.venue?.mode).toBe('physical');
    expect(r.event.capacity).toBeUndefined();
    expect(r.event.contactDetails).toEqual([
      {
        kind: 'email',
        value: 'ana@norvela.invalid',
        about: 'Ana Ruiz',
        source: {
          kind: 'note',
          proposalId: NOTE_ID,
          surface: 'telegram',
          quote: 'ana@norvela.invalid',
        },
      },
      {
        kind: 'phone',
        value: '+351 912 345 678',
        about: 'Ana Ruiz',
        source: {
          kind: 'note',
          proposalId: NOTE_ID,
          surface: 'telegram',
          quote: '+351 912 345 678',
        },
      },
    ]);
  });

  it('a held value (its clause says "not", "only") is never written, even ticked: only Added frees it', async () => {
    const s = await setup();
    const r = await applyNote(
      note(s.e._id, s.e.version, [
        f({ key: 'capacity', span: '60', value: '60', heldFor: 'not' }),
        f({ key: 'city', span: 'Lisbon', value: 'Lisbon' }),
      ]),
      s.deps,
    );
    expect(r.event.capacity).toBeUndefined();
    expect(r.event.city).toBe('Lisbon');
  });

  it('a new speaker, with no address, on the talks and confirmed for this event, with length and language', async () => {
    const s = await setup();
    const r = await applyNote(
      note(s.e._id, s.e.version, [
        f({ key: 'speaker', span: 'Perpetua Quill', value: 'Perpetua Quill' }),
        f({ key: 'speakerConfirmed', span: 'Perpetua Quill confirmed', value: 'confirmed' }),
        f({ key: 'talkDuration', span: '30 min', value: '30' }),
        f({ key: 'talkLanguage', span: 'in English', value: 'English' }),
      ]),
      s.deps,
    );
    const sp = (await s.speakers.findMany({ limit: 10 })).items[0];
    expect(sp?.emails).toEqual([]);
    expect(sp?.perEvent).toEqual([{ eventId: s.e._id, status: 'confirmed', updatedAt: T }]);
    expect(r.event.speakers).toEqual([
      { speakerId: sp?._id, durationMinutes: 30, language: 'English' },
    ]);
    expect(r.skipped).toEqual([]);
  });

  it('a start time moves the date instant with it; a date keeps the start time', async () => {
    const s = await setup();
    const r = await applyNote(
      note(s.e._id, s.e.version, [f({ key: 'startTime', span: '19:00', value: '19:00' })]),
      s.deps,
    );
    expect(r.event.date).toBe('2027-02-23T19:00:00.000Z');
    const s2 = await setup();
    const r2 = await applyNote(
      note(s2.e._id, s2.e.version, [f({ key: 'date', span: '2 March', value: '2027-03-02' })]),
      s2.deps,
    );
    expect(r2.event.date).toBe('2027-03-02T18:30:00.000Z');
  });

  it('an invited speaker goes to confirmed through the pipeline table; a declined one is refused', async () => {
    const s = await setup();
    const sp = await s.speakers.insert({
      name: 'Perpetua Quill',
      emails: [],
      handles: {},
      topics: [],
      links: {},
      perEvent: [{ eventId: s.e._id, status: 'declined', updatedAt: T }],
    });
    await expect(
      applyNote(
        note(s.e._id, s.e.version, [
          f({ key: 'speakerConfirmed', span: 'confirmed', value: 'confirmed', refId: sp._id }),
        ]),
        s.deps,
      ),
    ).rejects.toThrow(/cannot go from "declined" to "confirmed"/);
  });

  it('a confirmation alone leaves the event untouched: no empty write', async () => {
    const s = await setup();
    const sp = await s.speakers.insert({
      name: 'Perpetua Quill',
      emails: [],
      handles: {},
      topics: [],
      links: {},
      perEvent: [{ eventId: s.e._id, status: 'invited', updatedAt: T }],
    });
    const r = await applyNote(
      note(s.e._id, s.e.version, [
        f({ key: 'speakerConfirmed', span: 'confirmed', value: 'confirmed', refId: sp._id }),
      ]),
      s.deps,
    );
    expect(r.event.version).toBe(s.e.version);
    expect((await s.speakers.findById(sp._id))?.perEvent[0]?.status).toBe('confirmed');
  });

  it('no transaction here: an event write that fails names what was already created, with ids', async () => {
    const s = await setup();
    const failing = {
      ...s.deps,
      admin: Object.assign(Object.create(s.admin) as typeof s.admin, {
        patch: () => Promise.reject(new Error('the event write failed')),
      }),
    };
    const err = await applyNote(
      note(s.e._id, s.e.version, [
        f({ key: 'venue', span: 'NORVELA', value: 'NORVELA' }),
        f({ key: 'speaker', span: 'Perpetua Quill', value: 'Perpetua Quill' }),
        f({ key: 'capacity', span: '50 seats', value: '50' }),
      ]),
      failing,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PartialWriteError);
    const done = (err as PartialWriteError).done;
    const org = (await s.organisations.findMany()).items[0];
    const sp = (await s.speakers.findMany()).items[0];
    expect(done).toEqual([
      `created organisation NORVELA (${org?._id ?? ''}), venue`,
      `created speaker Perpetua Quill (${sp?._id ?? ''})`,
    ]);
    expect((err as Error).message).toContain('the event write failed');
    expect((await s.admin.find(s.e._id)).capacity).toBeUndefined();
  });

  it('a failure before anything was written is the plain error', async () => {
    const s = await setup();
    const failing = {
      ...s.deps,
      admin: Object.assign(Object.create(s.admin) as typeof s.admin, {
        patch: () => Promise.reject(new Error('the event write failed')),
      }),
    };
    const err = await applyNote(
      note(s.e._id, s.e.version, [f({ key: 'capacity', span: '50 seats', value: '50' })]),
      failing,
    ).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(PartialWriteError);
  });

  it('a confirmed notes line is removed; the other lines stay', async () => {
    const s = await setup();
    await s.admin.patch(s.e._id, { notes: 'NORVELA offered the room\nCo-host: Lisbon JUG' });
    const e = await s.admin.find(s.e._id);
    const r = await applyNote(
      note(e._id, e.version, [
        f({ key: 'venue', span: 'NORVELA', value: 'NORVELA' }),
        f({ key: 'notesLineRemoved', span: 'NORVELA', value: 'NORVELA offered the room' }),
      ]),
      s.deps,
    );
    expect(r.event.notes).toBe('Co-host: Lisbon JUG');
    expect(r.event.venueOrganisationId).toBeDefined();
  });

  it('a new co-host of the chosen kind; joins keeps the others, replaces leaves it alone', async () => {
    for (const mode of ['join', 'replace'] as const) {
      const s = await setup();
      const gdg = await s.organisations.insert({
        name: 'GDG Lisbon',
        kind: 'user_group',
        contacts: [],
        history: [],
      });
      await s.admin.patch(s.e._id, { coHostOrganisationIds: [gdg._id] });
      const e = await s.admin.find(s.e._id);
      const r = await applyNote(
        note(e._id, e.version, [
          f({
            key: 'coHost',
            span: 'Lisbon Python',
            value: 'Lisbon Python',
            unknownOrg: true,
            orgKind: 'user_group',
            listOthers: ['GDG Lisbon'],
            listMode: mode,
          }),
        ]),
        s.deps,
      );
      const py = (await s.organisations.findMany()).items.find((o) => o.name === 'Lisbon Python');
      expect(py?.kind).toBe('user_group');
      expect(r.event.coHostOrganisationIds).toEqual(
        mode === 'join' ? [gdg._id, py?._id] : [py?._id],
      );
    }
  });

  it('an unknown organisation with no kind chosen is never created', async () => {
    const s = await setup();
    const r = await applyNote(
      note(s.e._id, s.e.version, [
        f({ key: 'coHost', span: 'Lisbon Python', value: 'Lisbon Python', unknownOrg: true }),
      ]),
      s.deps,
    );
    expect((await s.organisations.findMany()).items).toEqual([]);
    expect(r.skipped).toEqual(['Lisbon Python: not created, no kind was chosen']);
  });
});
