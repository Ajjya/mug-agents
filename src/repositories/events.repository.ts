import { Inject, Injectable } from '@nestjs/common';
import type { Db } from 'mongodb';
import { isoDate, newEntityId, toStorage } from '../domain/common.js';
import {
  EventInputSchema,
  EventPatchSchema,
  EventSchema,
  type Event,
  type EventInput,
  type EventPatch,
  type EventPhase,
} from '../domain/event.schema.js';
import { COLLECTIONS } from '../mongo/indexes.js';
import { MONGO_DB } from '../mongo/tokens.js';
import { ledgered, MongoLedger, type LedgerSlots } from '../record/ledger.js';
import {
  BaseRepository,
  type FindManyOptions,
  type Page,
  type Repository,
} from './base.repository.js';

export const EVENTS_REPOSITORY = Symbol('EVENTS_REPOSITORY');

/** What callers (and agent tools) depend on; swap in an in-memory fake in tests. */
export interface EventsRepository extends Repository<EventInput, Event, EventPatch> {
  findByPhase(phase: EventPhase, options?: FindManyOptions): Promise<Page<Event>>;
  /** Events with `fromIso <= date < toIso` (half-open). Events without a date never match. */
  findByDateRange(fromIso: string, toIso: string, options?: FindManyOptions): Promise<Page<Event>>;
}

@Injectable()
export class MongoEventsRepository
  extends BaseRepository<typeof EventInputSchema, typeof EventSchema, typeof EventPatchSchema>
  implements EventsRepository
{
  /** M7: every write is declared and recorded in the provenance ledger (src/record/ledger.ts). */
  readonly ledger: LedgerSlots;

  override async insert(input: EventInput): Promise<Event> {
    const id = newEntityId();
    const r = await ledgered<Event>(this.ledger, 'event', {
      before: null,
      after: () => this.madeFrom(id, input),
      write: () => super.insertAs(id, input),
      versionNow: () => Promise.resolve(undefined),
    });
    return r as Event;
  }

  override async updateById(
    id: string,
    patch: EventPatch,
    expectedVersion: number,
  ): Promise<Event | null> {
    const before = await this.findById(id);
    if (!before) return null;
    return await ledgered<Event>(this.ledger, 'event', {
      before,
      expectedVersion,
      after: () => this.patched(before, patch),
      write: () => super.updateById(id, patch, expectedVersion),
      versionNow: async () => (await this.findById(id))?.version,
    });
  }

  constructor(@Inject(MONGO_DB) db: Db) {
    super(db.collection(COLLECTIONS.events), {
      input: EventInputSchema,
      doc: EventSchema,
      patch: EventPatchSchema,
    });
    this.ledger = new MongoLedger(db);
  }

  async findByPhase(phase: EventPhase, options?: FindManyOptions): Promise<Page<Event>> {
    // Re-validated at runtime: callers may be LLM-derived and must not smuggle in query operators.
    return await this.findWhere({ phase: EventInputSchema.shape.phase.parse(phase) }, options);
  }

  async findByDateRange(
    fromIso: string,
    toIso: string,
    options?: FindManyOptions,
  ): Promise<Page<Event>> {
    const from = toStorage(isoDate, fromIso);
    const to = toStorage(isoDate, toIso);
    return await this.findWhere({ date: { $gte: from, $lt: to } }, options);
  }
}
