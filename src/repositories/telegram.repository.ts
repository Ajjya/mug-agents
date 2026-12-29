import type { Db } from 'mongodb';
import { toObjectId } from '../domain/common.js';
import {
  TelegramCursorInputSchema,
  TelegramCursorPatchSchema,
  TelegramCursorSchema,
  TelegramNoteInputSchema,
  TelegramNotePatchSchema,
  TelegramNoteSchema,
  TelegramMessageInputSchema,
  TelegramMessagePatchSchema,
  TelegramMessageSchema,
  type TelegramMessage,
  type TelegramCursor,
  type TelegramNote,
  type TelegramNoteInput,
  type TelegramNotePatch,
} from '../domain/telegram.schema.js';
import { COLLECTIONS } from '../mongo/indexes.js';
import { BaseRepository, type Repository } from './base.repository.js';

export interface TelegramNotesRepository extends Repository<
  TelegramNoteInput,
  TelegramNote,
  TelegramNotePatch
> {
  findByUpdateId(updateId: number): Promise<TelegramNote | null>;
  /** The note waiting for a title, if any: the next plain message is that title. Most recent first. */
  awaitingTitle(): Promise<TelegramNote | null>;
}

export class MongoTelegramNotesRepository
  extends BaseRepository<
    typeof TelegramNoteInputSchema,
    typeof TelegramNoteSchema,
    typeof TelegramNotePatchSchema
  >
  implements TelegramNotesRepository
{
  constructor(db: Db) {
    super(db.collection(COLLECTIONS.telegramNotes), {
      input: TelegramNoteInputSchema,
      doc: TelegramNoteSchema,
      patch: TelegramNotePatchSchema,
    });
  }
  async findByUpdateId(updateId: number): Promise<TelegramNote | null> {
    return (await this.findWhere({ updateId }, { limit: 1 })).items[0] ?? null;
  }
  async awaitingTitle(): Promise<TelegramNote | null> {
    return (
      (await this.findWhere({ state: 'awaiting_title' }, { limit: 1, sort: 'desc' })).items[0] ??
      null
    );
  }
}

export interface TelegramCursorStore {
  get(): Promise<TelegramCursor | null>;
  /** Moves the cursor to `offset` (never backwards) and records when the bot asked. */
  advance(offset: number, at: Date): Promise<void>;
  /** M7: records that the photo hint was given; true the first time only. */
  firstPhotoHint(at: Date): Promise<boolean>;
}

/** M7: which message shows which proposal, and at which version. */
export interface TelegramMessagesStore {
  forProposal(proposalId: string): Promise<TelegramMessage | null>;
  byMessageId(messageId: number): Promise<TelegramMessage | null>;
  /** The newest message the bot sent for any proposal. */
  newest(): Promise<TelegramMessage | null>;
  /** Records (or moves) the message of a proposal and the version it shows. */
  shown(proposalId: string, messageId: number, version: number): Promise<void>;
}

export class MongoTelegramMessagesRepository
  extends BaseRepository<
    typeof TelegramMessageInputSchema,
    typeof TelegramMessageSchema,
    typeof TelegramMessagePatchSchema
  >
  implements TelegramMessagesStore
{
  constructor(db: Db) {
    super(db.collection(COLLECTIONS.telegramMessages), {
      input: TelegramMessageInputSchema,
      doc: TelegramMessageSchema,
      patch: TelegramMessagePatchSchema,
    });
  }
  async forProposal(proposalId: string): Promise<TelegramMessage | null> {
    return (
      (await this.findWhere({ proposalId: toObjectId(proposalId) }, { limit: 1 })).items[0] ?? null
    );
  }
  async byMessageId(messageId: number): Promise<TelegramMessage | null> {
    return (await this.findWhere({ messageId }, { limit: 1 })).items[0] ?? null;
  }
  async newest(): Promise<TelegramMessage | null> {
    const all = await this.collection.find({}).sort({ messageId: -1 }).limit(1).toArray();
    return all[0] ? this.read(all[0]) : null;
  }
  async shown(proposalId: string, messageId: number, version: number): Promise<void> {
    const row = await this.forProposal(proposalId);
    if (!row) {
      await this.insert({ proposalId, messageId, renderedVersion: version });
      return;
    }
    await this.updateWithRetry(row._id, () => ({ messageId, renderedVersion: version }));
  }
}

export class MongoTelegramCursorRepository
  extends BaseRepository<
    typeof TelegramCursorInputSchema,
    typeof TelegramCursorSchema,
    typeof TelegramCursorPatchSchema
  >
  implements TelegramCursorStore
{
  constructor(db: Db) {
    super(db.collection(COLLECTIONS.telegramCursor), {
      input: TelegramCursorInputSchema,
      doc: TelegramCursorSchema,
      patch: TelegramCursorPatchSchema,
    });
  }
  async get(): Promise<TelegramCursor | null> {
    return (await this.findWhere({ key: 'telegram' }, { limit: 1 })).items[0] ?? null;
  }
  async firstPhotoHint(at: Date): Promise<boolean> {
    const current = await this.get();
    if (current?.photoHintAt) return false;
    if (!current) {
      await this.insert({
        key: 'telegram',
        offset: 0,
        lastPolledAt: at.toISOString(),
        photoHintAt: at.toISOString(),
      });
      return true;
    }
    await this.updateWithRetry(current._id, () => ({ photoHintAt: at.toISOString() }));
    return true;
  }
  async advance(offset: number, at: Date): Promise<void> {
    const current = await this.get();
    if (!current) {
      await this.insert({ key: 'telegram', offset, lastPolledAt: at.toISOString() });
      return;
    }
    await this.updateWithRetry(current._id, (c) => ({
      offset: Math.max(c.offset, offset),
      lastPolledAt: at.toISOString(),
    }));
  }
}
