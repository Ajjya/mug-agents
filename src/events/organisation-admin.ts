import {
  identifierConflicts,
  organisationIdentifiers,
  type IdentifierConflict,
} from '../domain/event-identity.js';
import type { Event } from '../domain/event.schema.js';
import { OrganisationAliasSchema, type Organisation } from '../domain/organisation.schema.js';
import type { Speaker } from '../domain/speaker.schema.js';
import type { OrganisationsRepository } from '../repositories/organisations.repository.js';
import { allPages } from '../agents/planner/plan-persistence.js';
import { EventAdminError } from './event-admin.js';
import { segmentSpeakers } from './talk-order.js';

/**
 * M6: an organisation's aliases, edited the way an event's are (EventAdmin.editIdentifiers), with the same conflict rule
 * and the same refusal (its own minimum length, 5): one value too short, or an alias that would also be another organisation's name or alias, refuses the
 * whole write and names both. Only conflicts that involve the edited organisation count: two stored organisations
 * that already share a name are not this write's doing.
 */
export class OrganisationAdmin {
  constructor(private readonly organisations: OrganisationsRepository) {}

  async list(): Promise<Organisation[]> {
    return await allPages((after) =>
      this.organisations.findMany({ limit: 200, ...(after ? { after } : {}) }),
    );
  }

  async editAliases(
    id: string,
    edit: { add?: readonly string[]; remove?: readonly string[] },
  ): Promise<Organisation> {
    for (const v of edit.add ?? []) {
      const r = OrganisationAliasSchema.safeParse(v);
      if (!r.success)
        throw new EventAdminError(`"${v}": ${r.error.issues[0]?.message ?? 'invalid'}`);
    }
    const all = await this.list();
    const org = all.find((o) => o._id === id);
    if (!org) throw new EventAdminError(`No organisation ${id}`);
    const drop = new Set((edit.remove ?? []).map((v) => v.trim()));
    const aliases = (org.aliases ?? []).filter((v) => !drop.has(v));
    for (const v of edit.add ?? []) if (!aliases.includes(v.trim())) aliases.push(v.trim());
    const after = all.map((o) => (o._id === id ? { ...o, aliases } : o));
    const conflicts = identifierConflicts(after.map(organisationIdentifiers)).filter((c) =>
      c.ownerIds.includes(id),
    );
    if (conflicts.length > 0) throw new EventAdminError(refusal(conflicts, after));
    const updated = await this.organisations.updateById(id, { aliases }, org.version);
    if (!updated) throw new EventAdminError(`No organisation ${id}`);
    return updated;
  }
}

function refusal(conflicts: IdentifierConflict[], orgs: readonly Organisation[]): string {
  const name = (id: string): string => `${id} "${orgs.find((o) => o._id === id)?.name ?? '?'}"`;
  return `Refused, nothing written: ${conflicts
    .map((c) => `"${c.value}" would name ${c.ownerIds.map(name).join(' and ')}`)
    .join('; ')}`;
}

/**
 * Organisations and speakers no event refers to (venue, co-host, talk, run-of-show segment, agenda), the way orphan
 * receipt files are reported: listed, never removed. A speaker in an event's pipeline (perEvent) but on none of its
 * fields is listed too, with that status, so the report shows why it is there.
 */
export interface Unreferenced {
  organisations: Organisation[];
  speakers: { speaker: Speaker; pipeline: string[] }[];
}

export function unreferenced(
  events: readonly Event[],
  organisations: readonly Organisation[],
  speakers: readonly Speaker[],
): Unreferenced {
  const orgs = new Set<string>();
  const sps = new Set<string>();
  for (const e of events) {
    if (e.venueOrganisationId) orgs.add(e.venueOrganisationId);
    for (const id of e.coHostOrganisationIds) orgs.add(id);
    for (const t of e.speakers ?? []) sps.add(t.speakerId);
    for (const r of e.runOfShow ?? []) {
      for (const id of segmentSpeakers(r)) sps.add(id);
      if (r.presenter?.speakerId) sps.add(r.presenter.speakerId);
    }
    for (const a of e.agenda) if (a.speakerId) sps.add(a.speakerId);
  }
  const title = new Map(events.map((e) => [e._id, e.title]));
  return {
    organisations: organisations
      .filter((o) => !orgs.has(o._id))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    speakers: speakers
      .filter((s) => !sps.has(s._id))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((s) => ({
        speaker: s,
        pipeline: s.perEvent.map((p) => `${p.status} for "${title.get(p.eventId) ?? p.eventId}"`),
      })),
  };
}
