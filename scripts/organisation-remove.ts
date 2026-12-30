import { MongoError, ObjectId, type Db } from 'mongodb';
import type { Organisation } from '../src/domain/organisation.schema.js';
import { COLLECTIONS } from '../src/mongo/indexes.js';
import {
  changesFor,
  claimVersion,
  MongoLedger,
  releaseClaim,
  type LedgerSlots,
} from '../src/record/ledger.js';
import { requireDeclaration } from '../src/record/provenance.js';
import {
  organisationReferences,
  type OrganisationReference,
} from '../src/repositories/organisation-references.js';
import { MongoOrganisationsRepository } from '../src/repositories/organisations.repository.js';

/**
 * 16 Dec: the ONE delete in this project, and it is the organiser's, typed at a terminal (`npm run events --
 * organisation-remove`). Agents never delete: code under src/ has no delete call (test/unit/no-delete.test.ts), and
 * this module lives under scripts/ so nothing an agent runs can reach it. test/unit/no-delete.test.ts also checks
 * that no other script deletes.
 *
 * An organisation is removed only when nothing refers to it: no event (venue, co-host), no contact, no linked mail,
 * no open note. Declared like any write, and recorded FIRST, then deleted: the ledger holds the whole document as it was
 * before it goes. Standalone MongoDB has no transaction. When the delete does not happen, the organisation is still
 * there and the entry is marked abandoned: it removed nothing. The references are read again after the delete: if one
 * appeared in between, the document is put back exactly as it was and the removal is refused.
 */

/** Refused: something still refers to the organisation. Nothing was removed. */
export class OrganisationInUseError extends Error {
  constructor(
    readonly organisation: string,
    readonly references: OrganisationReference[],
  ) {
    super(
      `${organisation} is still referred to, so it is not removed: ${references.map((r) => r.what).join('; ')}`,
    );
    this.name = 'OrganisationInUseError';
  }
}

export async function takeOutUnreferencedOrganisation(
  db: Db,
  id: string,
  expectedVersion: number,
  ledger: LedgerSlots = new MongoLedger(db),
): Promise<Organisation> {
  const decl = requireDeclaration(`remove organisation ${id}`);
  const organisations = new MongoOrganisationsRepository(db);
  const before = await organisations.findById(id);
  if (!before) throw new Error(`No organisation ${id}`);
  const label = `${id} "${before.name}"`;
  const refs = await organisationReferences(db, id);
  if (refs.length > 0) throw new OrganisationInUseError(label, refs);
  const stale = new Error(`${label} changed since it was read: nothing removed`);
  if (before.version !== expectedVersion) throw stale;
  const changes = changesFor(decl, `remove organisation ${id}`, before, {});
  const coll = db.collection(COLLECTIONS.organisations);
  const _id = new ObjectId(id);
  const raw = await coll.findOne({ _id, version: expectedVersion });
  if (!raw) throw stale;
  const entry = await claimVersion(
    ledger,
    {
      entity: 'organisation',
      entityId: id.toLowerCase(),
      versionBefore: before.version,
      versionAfter: before.version + 1,
      at: new Date().toISOString(),
      via: decl.via,
      ...(decl.proposalId ? { proposalId: decl.proposalId } : {}),
      removed: true,
      changes,
    },
    async () => (await organisations.findById(id))?.version,
  );
  let removed = false;
  try {
    const r = await coll.deleteOne({ _id, version: expectedVersion });
    if (r.deletedCount !== 1) throw stale;
    removed = true;
    const late = await organisationReferences(db, id);
    if (late.length > 0) throw new OrganisationInUseError(label, late);
  } catch (err) {
    if (removed) await coll.insertOne(raw);
    // A lost connection does not say whether it was deleted: then the entry is left as it is.
    if (removed || !(err instanceof MongoError)) await releaseClaim(ledger, entry);
    throw err;
  }
  return before;
}
