import { z } from 'zod';
import { identifierConflicts, isLinkable, normaliseForMatch } from '../domain/event-identity.js';
import {
  EventIdentifierSchema,
  type Event,
  type EventInput,
  type EventPatch,
} from '../domain/event.schema.js';
import type { EventsRepository } from '../repositories/events.repository.js';
import { allPages } from '../agents/planner/plan-persistence.js';
import { utcToLocal } from './local-time.js';

/** A write the organiser asked for that the rules refuse. Nothing was written. */
export class EventAdminError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EventAdminError';
  }
}

export interface IdentifierEdit {
  addAliases?: readonly string[];
  removeAliases?: readonly string[];
  addExternalIds?: readonly string[];
  removeExternalIds?: readonly string[];
}

/**
 * The event a new one would duplicate: not cancelled, the same title (case and whitespace ignored), and the same
 * local day. When either has no date the title alone decides: a note creates its event before its date is written.
 */
export function duplicateOf(
  events: readonly Event[],
  candidate: { title: string; date?: string | undefined },
  timeZone: string,
): Event | undefined {
  const title = normaliseForMatch(candidate.title);
  const day = (iso: string): string => utcToLocal(iso, timeZone).day;
  return events.find(
    (e) =>
      isLinkable(e) &&
      normaliseForMatch(e.title) === title &&
      (e.date === undefined || candidate.date === undefined || day(e.date) === day(candidate.date)),
  );
}

/** "an event with this title already exists: <id> "Title" (2026-11-04, done)". */
export function describeDuplicate(e: Event, timeZone: string): string {
  const day = e.date ? utcToLocal(e.date, timeZone).day : 'no date';
  return `an event with this title already exists: ${e._id} "${e.title}" (${day}, ${e.phase})`;
}

/**
 * The organiser's writes to events (`npm run events`): creating one, its aliases and external ids, cancelling.
 * Never a delete: there is no delete in any repository. Nothing here is called by an agent or a model.
 */
export class EventAdmin {
  constructor(
    private readonly events: EventsRepository,
    /** EVENT_TIME_ZONE: whose calendar day two events share. */
    private readonly timeZone: string,
  ) {}

  async list(): Promise<Event[]> {
    return await allPages((after) =>
      this.events.findMany({ limit: 200, ...(after ? { after } : {}) }),
    );
  }

  /** Refuses a title and day another event already has. For a caller that writes other things before the event. */
  async refuseDuplicate(
    candidate: { title: string; date?: string | undefined },
    all?: readonly Event[],
  ): Promise<void> {
    const same = duplicateOf(all ?? (await this.list()), candidate, this.timeZone);
    if (same)
      throw new EventAdminError(
        `Refused, nothing written: ${describeDuplicate(same, this.timeZone)}. Use that event, or give this one another title.`,
      );
  }

  /** A new event, never a second copy of one. Its aliases and external ids go through the same rules as an edit. */
  async create(input: EventInput): Promise<Event> {
    const all = await this.list();
    await this.refuseDuplicate(input, all);
    this.refuseConflicts([...all, { _id: '(new event)', ...input }]);
    try {
      // The repository validates (and encodes ids and dates) before it writes: an invalid event is never stored.
      return await this.events.insert(input);
    } catch (err) {
      if (err instanceof z.ZodError) throw new EventAdminError(z.prettifyError(err));
      throw err;
    }
  }

  /**
   * Adds and removes aliases and external ids on one event, as ONE write: if any value is too short, or any alias
   * (whitespace collapsed, case ignored) or external id would then be on two events, nothing is written and the
   * error names every conflict and both events.
   */
  async editIdentifiers(id: string, edit: IdentifierEdit): Promise<Event> {
    for (const v of [...(edit.addAliases ?? []), ...(edit.addExternalIds ?? [])]) {
      const r = EventIdentifierSchema.safeParse(v);
      if (!r.success)
        throw new EventAdminError(`"${v}": ${r.error.issues[0]?.message ?? 'invalid'}`);
    }
    const all = await this.list();
    const event = all.find((e) => e._id === id);
    if (!event) throw new EventAdminError(`No event ${id}`);
    const apply = (
      current: readonly string[] | undefined,
      add?: readonly string[],
      remove?: readonly string[],
    ) => {
      const drop = new Set((remove ?? []).map((v) => v.trim()));
      const kept = (current ?? []).filter((v) => !drop.has(v));
      for (const v of add ?? []) if (!kept.includes(v.trim())) kept.push(v.trim());
      return kept;
    };
    const aliases = apply(event.aliases, edit.addAliases, edit.removeAliases);
    const externalIds = apply(event.externalIds, edit.addExternalIds, edit.removeExternalIds);
    this.refuseConflicts(all.map((e) => (e._id === id ? { ...e, aliases, externalIds } : e)));
    const updated = await this.events.updateById(id, { aliases, externalIds }, event.version);
    if (!updated) throw new EventAdminError(`No event ${id}`);
    return updated;
  }

  /**
   * Cancels an event: phase `cancelled`, with the reason appended to its notes. Reversible (it is a phase), and
   * nothing that refers to it changes. Linking ignores cancelled events.
   */
  async cancel(
    id: string,
    reason: string,
    now: Date = new Date(),
  ): Promise<{ before: Event; after: Event }> {
    const before = await this.events.findById(id);
    if (!before) throw new EventAdminError(`No event ${id}`);
    if (before.phase === 'cancelled') throw new EventAdminError(`Event ${id} is already cancelled`);
    const line = `Cancelled ${now.toISOString().slice(0, 10)} (was ${before.phase}): ${reason}`;
    const after = await this.events.updateById(
      id,
      { phase: 'cancelled', notes: before.notes ? `${before.notes}\n${line}` : line },
      before.version,
    );
    if (!after) throw new EventAdminError(`No event ${id}`);
    return { before, after };
  }

  /**
   * M5: writes record fields the organiser confirmed. Aliases and external ids go through editIdentifiers, never
   * here. Read-modify-write with retry; a value the schema refuses (a bank detail, a malformed time) writes nothing.
   */
  async patch(
    id: string,
    patch:
      | Omit<EventPatch, 'aliases' | 'externalIds'>
      | ((e: Event) => Omit<EventPatch, 'aliases' | 'externalIds'>),
  ): Promise<Event> {
    if (typeof patch !== 'function' && ('aliases' in patch || 'externalIds' in patch))
      throw new EventAdminError('aliases and external ids are edited with "events identify"');
    try {
      const updated = await this.events.updateWithRetry(id, (e) =>
        typeof patch === 'function' ? patch(e) : patch,
      );
      if (!updated) throw new EventAdminError(`No event ${id}`);
      return updated;
    } catch (err) {
      if (err instanceof z.ZodError) throw new EventAdminError(z.prettifyError(err));
      throw err;
    }
  }

  async find(id: string): Promise<Event> {
    const e = await this.events.findById(id);
    if (!e) throw new EventAdminError(`No event ${id}`);
    return e;
  }

  private refuseConflicts(
    events: readonly (Parameters<typeof identifierConflicts>[0][number] & { title: string })[],
  ): void {
    const conflicts = identifierConflicts(events);
    if (conflicts.length === 0) return;
    const name = (id: string): string =>
      `${id} "${events.find((e) => e._id === id)?.title ?? '?'}"`;
    throw new EventAdminError(
      `Refused, nothing written: ${conflicts
        .map(
          (c) =>
            `${c.kind === 'alias' ? 'alias' : 'external id'} "${c.value}" would be on ${c.ownerIds.map(name).join(' and ')}`,
        )
        .join('; ')}`,
    );
  }
}
