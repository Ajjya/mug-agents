import { Inject, Injectable } from '@nestjs/common';
import type { Db } from 'mongodb';
import { type EntityId, isEntityId, newEntityId, toObjectId } from '../domain/common.js';
import {
  SPEAKER_HANDLE_RE,
  SpeakerInputSchema,
  SpeakerPatchSchema,
  SpeakerSchema,
  type Speaker,
  type SpeakerInput,
  type SpeakerPatch,
} from '../domain/speaker.schema.js';
import { COLLECTIONS } from '../mongo/indexes.js';
import { MONGO_DB } from '../mongo/tokens.js';
import { ledgered, MongoLedger, type LedgerSlots } from '../record/ledger.js';
import {
  BaseRepository,
  type FindManyOptions,
  type Page,
  type Repository,
} from './base.repository.js';

export const SPEAKERS_REPOSITORY = Symbol('SPEAKERS_REPOSITORY');

/** What callers (and agent tools) depend on; swap in an in-memory fake in tests. */
export interface SpeakersRepository extends Repository<SpeakerInput, Speaker, SpeakerPatch> {
  /** Case-insensitive. Null when there is no such speaker or the email is not a valid address. */
  findByEmail(email: string): Promise<Speaker | null>;
  /** Speakers that have a `perEvent` entry for the event. Malformed ids match nothing. */
  findByEventId(eventId: EntityId, options?: FindManyOptions): Promise<Page<Speaker>>;
  /** By the stable handle a seed file or corpus manifest uses. Null when unknown or malformed. */
  findByHandle(handle: string): Promise<Speaker | null>;
}

/** The same normalisation the schema applies on write (trim/lower-case + format check). */
export function normaliseEmail(email: string): string | null {
  const emailSchema = SpeakerInputSchema.shape.emails.element;
  const result = emailSchema.safeParse(email.trim());
  return result.success ? result.data : null;
}

@Injectable()
export class MongoSpeakersRepository
  extends BaseRepository<typeof SpeakerInputSchema, typeof SpeakerSchema, typeof SpeakerPatchSchema>
  implements SpeakersRepository
{
  /**
   * M8: every write is declared and recorded in the provenance ledger, as for events and organisations. A speaker's
   * status for an event keeps only its current value; the ledger keeps what it was, when it changed and why.
   */
  readonly ledger: LedgerSlots;

  override async insert(input: SpeakerInput): Promise<Speaker> {
    const id = newEntityId();
    const r = await ledgered<Speaker>(this.ledger, 'speaker', {
      before: null,
      after: () => this.madeFrom(id, input),
      write: () => super.insertAs(id, input),
      versionNow: () => Promise.resolve(undefined),
    });
    return r as Speaker;
  }

  override async updateById(
    id: string,
    patch: SpeakerPatch,
    expectedVersion: number,
  ): Promise<Speaker | null> {
    const before = await this.findById(id);
    if (!before) return null;
    return await ledgered<Speaker>(this.ledger, 'speaker', {
      before,
      expectedVersion,
      after: () => this.patched(before, patch),
      write: () => super.updateById(id, patch, expectedVersion),
      versionNow: async () => (await this.findById(id))?.version,
    });
  }

  constructor(@Inject(MONGO_DB) db: Db) {
    super(db.collection(COLLECTIONS.speakers), {
      input: SpeakerInputSchema,
      doc: SpeakerSchema,
      patch: SpeakerPatchSchema,
    });
    this.ledger = new MongoLedger(db);
  }

  async findByEmail(email: string): Promise<Speaker | null> {
    const normalised = normaliseEmail(email);
    if (normalised === null) return null;
    const page = await this.findWhere({ emails: normalised }, { limit: 1 });
    return page.items[0] ?? null;
  }

  async findByEventId(eventId: EntityId, options?: FindManyOptions): Promise<Page<Speaker>> {
    if (!isEntityId(eventId)) return { items: [] };
    return this.findWhere({ 'perEvent.eventId': toObjectId(eventId) }, options);
  }

  async findByHandle(handle: string): Promise<Speaker | null> {
    if (typeof handle !== 'string' || !SPEAKER_HANDLE_RE.test(handle)) return null;
    const page = await this.findWhere({ handle }, { limit: 1 });
    return page.items[0] ?? null;
  }
}
