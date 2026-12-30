import type {
  Event,
  EventInput,
  EventPhase,
  EventSpeaker,
  PersonRef,
  RunOfShowItem,
} from '../domain/event.schema.js';
import type { OrganisationsRepository } from '../repositories/organisations.repository.js';
import type { SpeakersRepository } from '../repositories/speakers.repository.js';
import type { EventAdmin } from './event-admin.js';
import type { Effect } from './import-plan.js';
import { localToUtcIso } from './local-time.js';
import { createSpeakerFromName } from './new-speaker.js';
import type { Source } from './import-document.js';
import { declareWrite, type WriteDeclaration, type WriteSource } from '../record/provenance.js';
import { coHostPath } from '../record/provenance.js';

/**
 * Writes what the organiser ACCEPTED from an import plan, and nothing else. Speakers and organisations it creates were
 * each a proposal of their own, confirmed separately. Fields that depend on a rejected speaker are dropped and said so.
 * No model, ever: the effects are data produced by code from the document.
 */
export interface ApplyDeps {
  admin: EventAdmin;
  speakers: SpeakersRepository;
  organisations: OrganisationsRepository;
  timeZone: string;
  now: () => Date;
  /**
   * M7: where the values come from, for the provenance ledger: the document's file name, and the paragraph and line
   * each accepted effect was read from (its proposal option's first source).
   */
  provenance: { file: string; sourceOf?: (e: Effect) => Source | undefined };
}

export interface ApplyTarget {
  /** Create a new event with this title and phase... */
  create?: { title: string; phase?: EventPhase; notes?: string };
  /** ...or fill the EMPTY fields of an existing one. A field the event already has is never overwritten. */
  existing?: Event;
}

export interface ApplyResult {
  event: Event;
  created: { speakers: string[]; organisations: string[] };
  /** What was accepted and still could not be written, with why. */
  dropped: string[];
  /** Fields of an existing event that were already set and so were left as they are. */
  keptExisting: string[];
}

export async function applyImport(
  accepted: readonly Effect[],
  target: ApplyTarget,
  deps: ApplyDeps,
): Promise<ApplyResult> {
  return await declareWrite(
    { via: 'import', source: { kind: 'import', file: deps.provenance.file } },
    () => applyImportWrites(accepted, target, deps),
  );
}

/** The record path an accepted effect fills, for the ledger. */
function pathOf(e: Effect, ids: ReadonlyMap<string, string>): string | undefined {
  switch (e.t) {
    case 'day':
      return 'date';
    case 'event':
      return e.field;
    case 'listing':
      return `listing.${e.field}`;
    case 'outroLine':
      return 'listing.outro';
    case 'venueOrg':
    case 'createVenueOrg':
      return 'venueOrganisationId';
    case 'coHost':
      return coHostPath(e.organisationId);
    case 'talk': {
      const id = ids.get(e.key);
      return id ? `speakers.${id.toLowerCase()}.${e.field}` : undefined;
    }
    case 'runOfShow':
      return `runOfShow.${String(e.position)}`;
    default:
      return undefined;
  }
}

function eventDeclaration(
  accepted: readonly Effect[],
  ids: ReadonlyMap<string, string>,
  deps: ApplyDeps,
): WriteDeclaration {
  const byPath: Record<string, WriteSource> = {};
  for (const e of accepted) {
    const path = pathOf(e, ids);
    const src = deps.provenance.sourceOf?.(e);
    if (!path || !src || byPath[path]) continue;
    byPath[path] = {
      kind: 'import',
      file: deps.provenance.file,
      paragraph: src.paragraph,
      line: src.line.trim(),
    };
  }
  return {
    via: 'import',
    source: { kind: 'import', file: deps.provenance.file },
    byPath,
  };
}

async function applyImportWrites(
  accepted: readonly Effect[],
  target: ApplyTarget,
  deps: ApplyDeps,
): Promise<ApplyResult> {
  const result: ApplyResult = {
    event: undefined as unknown as Event,
    created: { speakers: [], organisations: [] },
    dropped: [],
    keptExisting: [],
  };
  const of = <T extends Effect['t']>(t: T): Extract<Effect, { t: T }>[] =>
    accepted.filter((e): e is Extract<Effect, { t: T }> => e.t === t);

  const day = of('day')[0]?.day;
  // Before the people and organisations are written: a refusal after them would leave them with no event.
  if (target.create)
    await deps.admin.refuseDuplicate({
      title: target.create.title,
      ...(day ? { date: localToUtcIso(day, '12:00', deps.timeZone) } : {}),
    });

  // ---- the people and organisations first: their ids go into the event ----
  let venueId = of('venueOrg')[0]?.organisationId;
  for (const v of of('createVenueOrg')) {
    const org = await deps.organisations.insert({
      name: v.name,
      kind: 'venue',
      contacts: [],
      history: [],
      ...(v.address ? { address: v.address } : {}),
    });
    venueId = org._id;
    result.created.organisations.push(`${org.name} (${org._id})`);
  }
  const ids = new Map<string, string>();
  for (const s of of('speakerIdentity')) ids.set(s.key, s.speakerId);
  for (const s of of('createSpeaker')) {
    const sp = await createSpeakerFromName(deps.speakers, s.name, s.linkedin);
    ids.set(s.key, sp._id);
    result.created.speakers.push(`${sp.name} (${sp._id})`);
  }

  // ---- the record ----
  const ev = (f: 'city' | 'startTime' | 'endTime'): string | undefined =>
    of('event').find((e) => e.field === f)?.value;
  const startTime = ev('startTime');
  const listing: NonNullable<EventInput['listing']> = {};
  for (const l of of('listing')) Object.assign(listing, { [l.field]: l.value });
  const outro = of('outroLine')
    .sort((a, b) => a.index - b.index)
    .map((o) => o.value);
  if (outro.length > 0) listing.outro = outro.join('\n');

  const talks = new Map<string, EventSpeaker>();
  for (const t of of('talk')) {
    const id = ids.get(t.key);
    if (!id) {
      result.dropped.push(`${t.field} of "${t.key}": the speaker was not confirmed`);
      continue;
    }
    const talk = talks.get(t.key) ?? { speakerId: id };
    talks.set(t.key, { ...talk, [t.field]: t.value });
  }
  for (const [key, id] of ids) if (!talks.has(key)) talks.set(key, { speakerId: id });

  const presenter: PersonRef | undefined = of('presenter')[0]?.ref;
  const runOfShow: RunOfShowItem[] = of('runOfShow')
    .sort((a, b) => a.position - b.position)
    .map((r) => {
      const speakerId = r.speakerKey ? ids.get(r.speakerKey) : undefined;
      if (r.kind === 'speaker' && !speakerId)
        result.dropped.push(
          `segment ${String(r.position + 1)}: kept without a speaker (none confirmed for it)`,
        );
      return {
        kind: r.kind,
        ...(speakerId ? { speakerId } : {}),
        ...(r.kind === 'host_talk' && presenter ? { presenter } : {}),
        runBy: r.runBy,
      };
    });

  const fields: Partial<EventInput> = {
    ...(day ? { date: localToUtcIso(day, startTime ?? '00:00', deps.timeZone) } : {}),
    ...(ev('city') ? { city: ev('city') } : {}),
    ...(startTime ? { startTime } : {}),
    ...(ev('endTime') ? { endTime: ev('endTime') } : {}),
    ...(venueId ? { venueOrganisationId: venueId, venue: { mode: 'physical' as const } } : {}),
    ...(Object.keys(listing).length > 0 ? { listing } : {}),
    ...(talks.size > 0 ? { speakers: [...talks.values()] } : {}),
    ...(runOfShow.length > 0 ? { runOfShow } : {}),
  };
  const coHosts = of('coHost').map((c) => c.organisationId);

  let event: Event;
  const decl = eventDeclaration(accepted, ids, deps);
  if (target.create) {
    const create = target.create;
    const phase =
      create.phase ?? (fields.date && new Date(fields.date) < deps.now() ? 'done' : 'planning');
    event = await declareWrite(decl, () =>
      deps.admin.create({
        title: create.title,
        phase,
        coHostOrganisationIds: coHosts,
        agenda: [],
        ...(create.notes ? { notes: create.notes } : {}),
        ...fields,
      }),
    );
  } else if (target.existing) {
    const existing = target.existing;
    const patch: Partial<EventInput> = {};
    for (const [k, v] of Object.entries(fields) as [keyof EventInput, unknown][]) {
      if (k === 'listing' || k === 'speakers') continue;
      if (existing[k] === undefined || (Array.isArray(existing[k]) && existing[k].length === 0))
        Object.assign(patch, { [k]: v });
      else result.keptExisting.push(k);
    }
    if (fields.listing) {
      const merged = { ...(existing.listing ?? {}) };
      for (const [k, v] of Object.entries(fields.listing)) {
        if (k in merged) result.keptExisting.push(`listing.${k}`);
        else Object.assign(merged, { [k]: v });
      }
      patch.listing = merged;
    }
    if (fields.speakers) {
      const have = existing.speakers ?? [];
      const add = fields.speakers.filter(
        (t) => !have.some((h) => h.speakerId.toLowerCase() === t.speakerId.toLowerCase()),
      );
      for (const t of fields.speakers)
        if (!add.includes(t)) result.keptExisting.push(`speakers[${t.speakerId}]`);
      patch.speakers = [...have, ...add];
    }
    const newCoHosts = coHosts.filter((c) => !existing.coHostOrganisationIds.includes(c));
    if (newCoHosts.length > 0)
      patch.coHostOrganisationIds = [...existing.coHostOrganisationIds, ...newCoHosts];
    const updated = await declareWrite(decl, () => deps.admin.patch(existing._id, patch));
    event = updated;
  } else throw new Error('applyImport: neither create nor existing');
  result.event = event;

  // ---- the speakers' side: confirmed for this event, and a LinkedIn where they had none ----
  const at = deps.now().toISOString();
  for (const [key, id] of ids) {
    const linkedin = of('speakerLinkedin').find((l) => l.key === key)?.url;
    await deps.speakers.updateWithRetry(id, (sp) => ({
      ...(sp.perEvent.some((p) => p.eventId.toLowerCase() === event._id.toLowerCase())
        ? {}
        : {
            perEvent: [
              ...sp.perEvent,
              { eventId: event._id, status: 'confirmed' as const, updatedAt: at },
            ],
          }),
      ...(linkedin && sp.handles.linkedin === undefined
        ? { handles: { ...sp.handles, linkedin } }
        : {}),
    }));
  }
  return result;
}
