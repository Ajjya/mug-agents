import type { Db } from 'mongodb';
import { z } from 'zod';
import { documentShape, isoDate } from '../domain/common.js';
import { COLLECTIONS } from '../mongo/indexes.js';
import { BaseRepository } from '../repositories/base.repository.js';
import {
  diffLeaves,
  requireDeclaration,
  sourceFor,
  UndeclaredWriteError,
  WRITE_VIAS,
  WriteSourceSchema,
  type WriteDeclaration,
} from './provenance.js';

/**
 * M7: `record_changes`, the provenance ledger. Append-only: one entry per write to an event, an organisation or (M8) a
 * speaker, one
 * change per changed leaf path, each with the source its write declared. Written by the repositories themselves (see
 * `ledgered`), so no caller can skip it.
 */

/** M8 added `speaker`: a speaker's status for an event is history too ("Basil was confirmed until 16 Dec"). */
export const LEDGER_ENTITIES = ['event', 'organisation', 'speaker'] as const;
export type LedgerEntity = (typeof LEDGER_ENTITIES)[number];

export const LedgerChangeSchema = z
  .object({
    path: z.string().min(1),
    before: z.unknown().optional(),
    after: z.unknown().optional(),
    source: WriteSourceSchema,
  })
  .strict();
export type LedgerChange = z.infer<typeof LedgerChangeSchema>;

export const LedgerEntryInputSchema = z
  .object({
    entity: z.enum(LEDGER_ENTITIES),
    entityId: z.string().regex(/^[0-9a-f]{24}$/i),
    versionBefore: z.number().int().nonnegative(),
    versionAfter: z.number().int().positive(),
    at: isoDate,
    via: z.enum(WRITE_VIAS),
    proposalId: z.string().optional(),
    /** 16 Dec: the document itself was removed (only an unreferenced organisation can be): every leaf is a `before`. */
    removed: z.literal(true).optional(),
    changes: z.array(LedgerChangeSchema),
  })
  .strict();
export const LedgerEntrySchema = LedgerEntryInputSchema.extend(documentShape);
export type LedgerEntryInput = z.infer<typeof LedgerEntryInputSchema>;
export type LedgerEntry = z.infer<typeof LedgerEntrySchema>;

export interface LedgerStore {
  record(entry: LedgerEntryInput): Promise<void>;
  /** Every entry for one entity, oldest first. */
  forEntity(entity: LedgerEntity, entityId: string): Promise<LedgerEntry[]>;
  /** Every entry, oldest first (the feed). */
  all(): Promise<LedgerEntry[]>;
}

export class MongoLedger
  extends BaseRepository<
    typeof LedgerEntryInputSchema,
    typeof LedgerEntrySchema,
    typeof LedgerEntryInputSchema
  >
  implements LedgerStore
{
  constructor(db: Db) {
    super(db.collection(COLLECTIONS.recordChanges), {
      input: LedgerEntryInputSchema,
      doc: LedgerEntrySchema,
      patch: LedgerEntryInputSchema,
    });
  }
  async record(entry: LedgerEntryInput): Promise<void> {
    await this.insert(entry);
  }
  async forEntity(entity: LedgerEntity, entityId: string): Promise<LedgerEntry[]> {
    return await this.everyPage({ entity, entityId: entityId.toLowerCase() });
  }
  async all(): Promise<LedgerEntry[]> {
    return await this.everyPage({});
  }
  private async everyPage(filter: Record<string, unknown>): Promise<LedgerEntry[]> {
    const out: LedgerEntry[] = [];
    let after: string | undefined;
    do {
      const page = await this.findWhere(filter, { limit: 200, ...(after ? { after } : {}) });
      out.push(...page.items);
      after = page.nextCursor;
    } while (after);
    return out;
  }
}

/** The changes of one write, each with its declared source. Throws when a changed path has none. */
export function changesFor(
  decl: WriteDeclaration,
  what: string,
  before: unknown,
  after: unknown,
): LedgerChange[] {
  return diffLeaves(before, after).map((c) => {
    const source = sourceFor(decl, c.path);
    if (!source) throw new UndeclaredWriteError(`${what}, path ${c.path}`);
    return { ...c, source };
  });
}

/**
 * The one way a ledgered repository writes. The declaration is required BEFORE anything is written; the paths it does
 * not cover are checked against the document as it would be, before the write. The ledger entry is appended after the
 * write: MongoDB here is standalone, with no transaction, and a missing entry then shows as "no source", never as a
 * false one.
 */
export async function ledgered<T extends { _id: string; version: number }>(
  ledger: LedgerStore,
  entity: LedgerEntity,
  before: T | null,
  predict: ((before: T | null) => unknown) | undefined,
  write: () => Promise<T | null>,
): Promise<T | null> {
  const what = `${before ? 'an update of' : 'a new'} ${entity}${before ? ` ${before._id}` : ''}`;
  const decl = requireDeclaration(what);
  if (predict) changesFor(decl, what, before, predict(before));
  const after = await write();
  if (!after) return after;
  const changes = changesFor(decl, what, before, after);
  await ledger.record({
    entity,
    entityId: after._id.toLowerCase(),
    versionBefore: before?.version ?? 0,
    versionAfter: after.version,
    at: new Date().toISOString(),
    via: decl.via,
    ...(decl.proposalId ? { proposalId: decl.proposalId } : {}),
    changes,
  });
  return after;
}

/** An in-process ledger, for tests and for the in-memory repositories. */
export class InMemoryLedger implements LedgerStore {
  readonly entries: LedgerEntry[] = [];
  record(entry: LedgerEntryInput): Promise<void> {
    // Validated as the Mongo store validates it: domain -> storage, then kept in the domain shape.
    z.encode(LedgerEntryInputSchema, entry);
    const parsed = structuredClone(entry);
    const now = new Date().toISOString();
    this.entries.push({
      ...parsed,
      _id: (this.entries.length + 1).toString(16).padStart(24, '0'),
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    return Promise.resolve();
  }
  forEntity(entity: LedgerEntity, entityId: string): Promise<LedgerEntry[]> {
    return Promise.resolve(
      this.entries.filter((e) => e.entity === entity && e.entityId === entityId.toLowerCase()),
    );
  }
  all(): Promise<LedgerEntry[]> {
    return Promise.resolve([...this.entries]);
  }
}
