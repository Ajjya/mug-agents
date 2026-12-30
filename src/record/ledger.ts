import { MongoError, type Db } from 'mongodb';
import { z } from 'zod';
import { documentShape, isoDate } from '../domain/common.js';
import { COLLECTIONS } from '../mongo/indexes.js';
import {
  BaseRepository,
  DuplicateKeyError,
  VersionConflictError,
  withUnset,
} from '../repositories/base.repository.js';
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
    /** The write was refused after this was recorded. Means nothing once the document has reached `versionAfter`. */
    abandoned: z.literal(true).optional(),
    /** Writes of this same version that never landed, whose place this one took. */
    earlier: z
      .array(
        z
          .object({
            at: isoDate,
            via: z.enum(WRITE_VIAS),
            proposalId: z.string().optional(),
            changes: z.array(LedgerChangeSchema),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();
export const LedgerEntrySchema = LedgerEntryInputSchema.extend(documentShape);
export type LedgerEntryInput = z.infer<typeof LedgerEntryInputSchema>;
export type LedgerEntry = z.infer<typeof LedgerEntrySchema>;

export interface LedgerStore {
  record(entry: LedgerEntryInput): Promise<LedgerEntry>;
  /**
   * Every entry for one entity, oldest first. With `upTo`, the document's version: only those whose write landed.
   * Anything that says where a value comes from passes it.
   */
  forEntity(entity: LedgerEntity, entityId: string, upTo?: number): Promise<LedgerEntry[]>;
  /** Every entry, oldest first (the feed). */
  all(): Promise<LedgerEntry[]>;
}

/** What a write needs besides: the entry at a version, and to replace one whose write never landed. */
export interface LedgerSlots extends LedgerStore {
  slot(entity: LedgerEntity, entityId: string, versionAfter: number): Promise<LedgerEntry | null>;
  /** Throws VersionConflictError when the entry is no longer as it was read. */
  replace(held: LedgerEntry, entry: LedgerEntryInput): Promise<LedgerEntry>;
}

/** The optional keys an entry may hold: taken off when it is replaced by one without them. */
const OPTIONAL_KEYS = ['proposalId', 'removed', 'abandoned', 'earlier'] as const;

export class MongoLedger
  extends BaseRepository<
    typeof LedgerEntryInputSchema,
    typeof LedgerEntrySchema,
    typeof LedgerEntryInputSchema
  >
  implements LedgerSlots
{
  constructor(db: Db) {
    super(db.collection(COLLECTIONS.recordChanges), {
      input: LedgerEntryInputSchema,
      doc: LedgerEntrySchema,
      patch: LedgerEntryInputSchema,
    });
  }
  async record(entry: LedgerEntryInput): Promise<LedgerEntry> {
    return await this.insert(entry);
  }
  async slot(
    entity: LedgerEntity,
    entityId: string,
    versionAfter: number,
  ): Promise<LedgerEntry | null> {
    const page = await this.findWhere(
      { entity, entityId: entityId.toLowerCase(), versionAfter },
      { limit: 1 },
    );
    return page.items[0] ?? null;
  }
  async replace(held: LedgerEntry, entry: LedgerEntryInput): Promise<LedgerEntry> {
    const gone = OPTIONAL_KEYS.filter((k) => entry[k] === undefined);
    const r = await this.updateById(held._id, withUnset(entry, gone), held.version);
    if (!r) throw new VersionConflictError(held._id, held.version);
    return r;
  }
  async forEntity(entity: LedgerEntity, entityId: string, upTo?: number): Promise<LedgerEntry[]> {
    return await this.everyPage({
      entity,
      entityId: entityId.toLowerCase(),
      ...(upTo === undefined ? {} : { versionAfter: { $lte: upTo } }),
    });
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

/** An entry whose write has not landed after this long is taken for one that never will: its process died. */
export const STALE_CLAIM_MS = 60_000;

/** How long a write waits for another one that is between its two steps, which takes milliseconds. */
export const CLAIM_WAIT_MS = 2_000;

/**
 * Another write claimed this version less than a minute ago and has not finished: most likely its process died. The
 * version stays claimed until the minute is up. Nothing was written.
 */
export class WriteUnderWayError extends Error {
  constructor(public readonly entity: LedgerEntity) {
    super(
      `Something was being written to this ${entity} a moment ago, so this was not saved. Try again in a minute.`,
    );
    this.name = 'WriteUnderWayError';
  }
}

/**
 * Claim `versionAfter` in the ledger, before the document is written. One entry per version (a unique index), so a
 * claim whose write never landed would refuse every later write to that document: the next write takes it over, and
 * the attempt stays on the entry under `earlier`.
 */
export async function claimVersion(
  ledger: LedgerSlots,
  entry: LedgerEntryInput,
  versionNow: () => Promise<number | undefined>,
): Promise<LedgerEntry> {
  try {
    return await ledger.record(entry);
  } catch (err) {
    if (!(err instanceof DuplicateKeyError)) throw err;
  }
  const conflict = new VersionConflictError(entry.entityId, entry.versionBefore);
  const giveUp = Date.now() + CLAIM_WAIT_MS;
  for (;;) {
    const held = await ledger.slot(entry.entity, entry.entityId, entry.versionAfter);
    // The other write landed (the usual case, within milliseconds): the caller reads again and tries again.
    if (!held || (await versionNow()) !== entry.versionBefore) throw conflict;
    if (held.abandoned || Date.now() - Date.parse(held.at) >= STALE_CLAIM_MS) {
      const { at, via, proposalId, changes } = held;
      const attempt = { at, via, ...(proposalId ? { proposalId } : {}), changes };
      try {
        return await ledger.replace(held, {
          ...entry,
          earlier: [...(held.earlier ?? []), attempt],
        });
      } catch (e) {
        throw e instanceof VersionConflictError ? conflict : e;
      }
    }
    if (Date.now() >= giveUp) throw new WriteUnderWayError(entry.entity);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** The write a claim was for did not happen: say so on it, and free its version for the next write. */
export async function releaseClaim(ledger: LedgerSlots, entry: LedgerEntry): Promise<void> {
  try {
    await ledger.replace(entry, { ...inputOf(entry), abandoned: true });
  } catch {
    // Left as a crash leaves it: taken over once it is stale.
  }
}

/**
 * The one way a ledgered repository writes: the ledger entry FIRST, then the document. MongoDB here is standalone,
 * with no transaction; stopped between the two, it leaves an entry for a version the document never reached, never a
 * value with no source. Such an entry is not the source of anything: readers pass the document's version to
 * `forEntity`.
 *
 * `after` is the document as it will read back, so the entry holds what is stored and a bad value is refused before
 * either write.
 */
export async function ledgered<T extends { _id: string; version: number }>(
  ledger: LedgerSlots,
  entity: LedgerEntity,
  w: {
    before: T | null;
    /** For an update: the version the caller read. */
    expectedVersion?: number;
    after: () => T;
    write: () => Promise<T | null>;
    versionNow: () => Promise<number | undefined>;
  },
): Promise<T | null> {
  const { before } = w;
  const what = `${before ? 'an update of' : 'a new'} ${entity}${before ? ` ${before._id}` : ''}`;
  const decl = requireDeclaration(what);
  if (before && w.expectedVersion !== undefined && before.version !== w.expectedVersion)
    throw new VersionConflictError(before._id, w.expectedVersion);
  const after = w.after();
  const versionBefore = before?.version ?? 0;
  const entry = await claimVersion(
    ledger,
    {
      entity,
      entityId: after._id.toLowerCase(),
      versionBefore,
      versionAfter: versionBefore + 1,
      at: new Date().toISOString(),
      via: decl.via,
      ...(decl.proposalId ? { proposalId: decl.proposalId } : {}),
      changes: changesFor(decl, what, before, after),
    },
    w.versionNow,
  );
  try {
    const written = await w.write();
    if (!written) await releaseClaim(ledger, entry);
    return written;
  } catch (err) {
    // The driver's own errors (a lost connection) do not say whether the write landed: the claim is left to go stale.
    if (!(err instanceof MongoError)) await releaseClaim(ledger, entry);
    throw err;
  }
}

function inputOf(e: LedgerEntry): LedgerEntryInput {
  const { _id, version: _v, createdAt: _c, updatedAt: _u, ...input } = e;
  return input;
}

/** An in-process ledger, for tests and for the in-memory repositories. */
export class InMemoryLedger implements LedgerSlots {
  readonly entries: LedgerEntry[] = [];
  async record(entry: LedgerEntryInput): Promise<LedgerEntry> {
    // Validated as the Mongo store validates it: domain -> storage, then kept in the domain shape.
    z.encode(LedgerEntryInputSchema, entry);
    if (await this.slot(entry.entity, entry.entityId, entry.versionAfter))
      throw new DuplicateKeyError(COLLECTIONS.recordChanges, { versionAfter: 1 });
    const parsed = structuredClone(entry);
    const now = new Date().toISOString();
    const stored: LedgerEntry = {
      ...parsed,
      _id: (this.entries.length + 1).toString(16).padStart(24, '0'),
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.entries.push(stored);
    return stored;
  }
  slot(entity: LedgerEntity, entityId: string, versionAfter: number): Promise<LedgerEntry | null> {
    return Promise.resolve(
      this.entries.find(
        (e) =>
          e.entity === entity &&
          e.entityId === entityId.toLowerCase() &&
          e.versionAfter === versionAfter,
      ) ?? null,
    );
  }
  replace(held: LedgerEntry, entry: LedgerEntryInput): Promise<LedgerEntry> {
    const i = this.entries.findIndex((e) => e._id === held._id && e.version === held.version);
    if (i < 0) return Promise.reject(new VersionConflictError(held._id, held.version));
    const { _id, version, createdAt } = held;
    const next: LedgerEntry = {
      ...structuredClone(entry),
      _id,
      version: version + 1,
      createdAt,
      updatedAt: new Date().toISOString(),
    };
    this.entries[i] = next;
    return Promise.resolve(next);
  }
  forEntity(entity: LedgerEntity, entityId: string, upTo = Infinity): Promise<LedgerEntry[]> {
    return Promise.resolve(
      this.entries.filter(
        (e) =>
          e.entity === entity && e.entityId === entityId.toLowerCase() && e.versionAfter <= upTo,
      ),
    );
  }
  all(): Promise<LedgerEntry[]> {
    return Promise.resolve([...this.entries]);
  }
}
