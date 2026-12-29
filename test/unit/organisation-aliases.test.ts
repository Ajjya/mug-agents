import { describe, expect, it } from 'vitest';
import { organisationNamed } from '../../src/domain/event-identity.js';
import type { Event } from '../../src/domain/event.schema.js';
import { EventAdminError } from '../../src/events/event-admin.js';
import { OrganisationAdmin, unreferenced } from '../../src/events/organisation-admin.js';
import {
  FIXTURE_WRITES,
  InMemoryOrganisationsRepository,
  InMemorySpeakersRepository,
} from '../support/in-memory.repositories.js';

async function setup() {
  const repo = new InMemoryOrganisationsRepository(FIXTURE_WRITES);
  const admin = new OrganisationAdmin(repo);
  const jug = await repo.insert({
    name: 'Java User Group Lisbon',
    kind: 'user_group',
    contacts: [],
    history: [],
  });
  const gdg = await repo.insert({
    name: 'GDG Lisbon',
    kind: 'user_group',
    contacts: [],
    history: [],
  });
  return { repo, admin, jug, gdg };
}

describe('organisation aliases: the event alias rule, reused', () => {
  it('an alias names the organisation, accents and case ignored', async () => {
    const s = await setup();
    await s.admin.editAliases(s.jug._id, { add: ['Lisbon JUG', 'JUG Lisbon'] });
    const all = await s.admin.list();
    expect(organisationNamed(all, 'lisbon  jug')?._id).toBe(s.jug._id);
    expect(organisationNamed(all, 'Java User Group Lisbon')?._id).toBe(s.jug._id);
    expect(organisationNamed(all, 'JUG')).toBeUndefined();
  });

  it("too short, or another organisation's name or alias: the whole write is refused", async () => {
    const s = await setup();
    await expect(s.admin.editAliases(s.jug._id, { add: ['JUG'] })).rejects.toThrow(/too loose/);
    await expect(s.admin.editAliases(s.jug._id, { add: ['LxJUG'] })).resolves.toBeDefined();
    await expect(
      s.admin.editAliases(s.jug._id, { add: ['Lisbon JUG', 'gdg  lisbon'] }),
    ).rejects.toThrow(EventAdminError);
    expect((await s.repo.findById(s.jug._id))?.aliases).toEqual(['LxJUG']);
    await s.admin.editAliases(s.gdg._id, { add: ['Google Developer Group Lisboa'] });
    await expect(
      s.admin.editAliases(s.jug._id, { add: ['Google Developer Group Lisboa'] }),
    ).rejects.toThrow(/would name/);
  });

  it('an alias is removed the same way', async () => {
    const s = await setup();
    await s.admin.editAliases(s.jug._id, { add: ['Lisbon JUG', 'JUG Lisbon'] });
    const after = await s.admin.editAliases(s.jug._id, { remove: ['JUG Lisbon'] });
    expect(after.aliases).toEqual(['Lisbon JUG']);
  });
});

describe('unreferenced: organisations and speakers no event refers to', () => {
  it('lists what no venue, co-host, talk or segment points at, and says why a pipeline speaker is there', async () => {
    const s = await setup();
    const speakers = new InMemorySpeakersRepository(FIXTURE_WRITES);
    const on = await speakers.insert({
      name: 'On Stage',
      emails: [],
      handles: {},
      topics: [],
      links: {},
      perEvent: [],
    });
    const off = await speakers.insert({
      name: 'Only Invited',
      emails: [],
      handles: {},
      topics: [],
      links: {},
      perEvent: [
        {
          eventId: 'eeeeeeeeeeeeeeeeeeeeeee1',
          status: 'invited',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    });
    const e = {
      _id: 'eeeeeeeeeeeeeeeeeeeeeee1',
      title: 'Feb',
      phase: 'planning',
      coHostOrganisationIds: [s.jug._id],
      agenda: [],
      speakers: [{ speakerId: on._id }],
      version: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    } as Event;
    const r = unreferenced([e], await s.admin.list(), (await speakers.findMany()).items);
    expect(r.organisations.map((o) => o.name)).toEqual(['GDG Lisbon']);
    expect(r.speakers.map((x) => [x.speaker._id, x.pipeline])).toEqual([
      [off._id, ['invited for "Feb"']],
    ]);
  });
});
