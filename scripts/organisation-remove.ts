import { ObjectId, type Db } from 'mongodb';
import type { Organisation } from '../src/domain/organisation.schema.js';
import { COLLECTIONS } from '../src/mongo/indexes.js';
import { changesFor, MongoLedger, type LedgerStore } from '../src/record/ledger.js';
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
 * no open note. Declared like any write; the ledger keeps the whole document as it was. Standalone MongoDB has no
 * transaction, so the references are read again after the removal: if one appeared in between, or the ledger entry
 * cannot be written, the document is put back exactly as it was and the removal is refused.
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
  ledger: LedgerStore = new MongoLedger(db),
): Promise<Organisation> {
  const decl = requireDeclaration(`remove organisation ${id}`);
  const before = await new MongoOrganisationsRepository(db).findById(id);
  if (!before) throw new Error(`No organisation ${id}`);
  const label = `${id} "${before.name}"`;
  const refs = await organisationReferences(db, id);
  if (refs.length > 0) throw new OrganisationInUseError(label, refs);
  const stale = new Error(`${label} changed since it was read: nothing removed`);
  if (before.version !== expectedVersion) throw stale;
  const changes = changesFor(decl, `remove organisation ${id}`, before, {});
  const coll = db.collection(COLLECTIONS.organisations);
  const raw = await coll.findOne({ _id: new ObjectId(id), version: expectedVersion });
  if (!raw) throw stale;
  const r = await coll.deleteOne({ _id: raw._id, version: expectedVersion });
  if (r.deletedCount !== 1) throw stale;
  try {
    const late = await organisationReferences(db, id);
    if (late.length > 0) throw new OrganisationInUseError(label, late);
    await ledger.record({
      entity: 'organisation',
      entityId: id,
      versionBefore: before.version,
      versionAfter: before.version + 1,
      at: new Date().toISOString(),
      via: decl.via,
      ...(decl.proposalId ? { proposalId: decl.proposalId } : {}),
      removed: true,
      changes,
    });
  } catch (err) {
    await coll.insertOne(raw);
    throw err;
  }
  return before;
}
