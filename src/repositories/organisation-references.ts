import { ObjectId, type Db } from 'mongodb';
import { COLLECTIONS } from '../mongo/indexes.js';

/**
 * 16 Dec: everything that can refer to an organisation, read straight from the collections that hold the references.
 * Used by the one path that removes an organisation, before and again after the removal. Speakers do not refer to
 * organisations (the speaker schema has no organisation field); a schema that gains one must be added here.
 */
export interface OrganisationReference {
  /** What refers to it, in words: "event 6b05… "Vector search in production" (co-host)". */
  what: string;
}

const OPEN_PROPOSAL_STATES = ['reading', 'pending', 'awaiting_title', 'writing'];

export async function organisationReferences(db: Db, id: string): Promise<OrganisationReference[]> {
  const oid = new ObjectId(id);
  const either = { $in: [oid, id] };
  const out: OrganisationReference[] = [];
  const events = db.collection(COLLECTIONS.events);
  for (const e of await events
    .find({ $or: [{ venueOrganisationId: either }, { coHostOrganisationIds: either }] })
    .project<{ _id: ObjectId; title?: string; venueOrganisationId?: unknown }>({
      title: 1,
      venueOrganisationId: 1,
    })
    .toArray()) {
    const venue = String(e.venueOrganisationId) === id;
    out.push({
      what: `event ${e._id.toHexString()} "${e.title ?? ''}" (${venue ? 'venue' : 'co-host'})`,
    });
  }
  for (const c of await db
    .collection(COLLECTIONS.contacts)
    .find({ organisationId: either })
    .project<{ _id: ObjectId; name?: string }>({ name: 1 })
    .toArray())
    out.push({ what: `contact ${c._id.toHexString()}${c.name ? ` "${c.name}"` : ''}` });
  const mail = await db
    .collection(COLLECTIONS.inboundMessages)
    .countDocuments({ linkedOrganisationId: either });
  if (mail > 0) out.push({ what: `${String(mail)} inbound message(s) linked to it` });
  for (const p of await db
    .collection(COLLECTIONS.proposals)
    .find({
      state: { $in: OPEN_PROPOSAL_STATES },
      $or: [{ 'payload.fields.refId': either }, { 'payload.fields.nearOrgs.id': either }],
    })
    .project<{ _id: ObjectId }>({ _id: 1 })
    .toArray())
    out.push({ what: `open note ${p._id.toHexString()} (in the queue)` });
  return out;
}
