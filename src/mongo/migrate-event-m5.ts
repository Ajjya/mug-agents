import type { Collection, Document, ObjectId } from 'mongodb';

/**
 * M5, one-off and idempotent, on the raw `events` collection (the schema no longer accepts a bare number, so this
 * cannot go through the repository): `capacity: 60` becomes `capacity: { value: 60 }`, with NO source. Nothing says
 * where an old number came from, and inventing a source would make it look authoritative; `show` and `missing` say
 * "no source" until the organiser replaces it with a value that has one.
 */
export interface EventM5Report {
  capacityWrapped: { id: string; title: string; value: number }[];
  written: boolean;
}

export async function migrateEventsM5(
  events: Collection,
  { write }: { write: boolean },
): Promise<EventM5Report> {
  const report: EventM5Report = { capacityWrapped: [], written: write };
  const docs = await events.find({ capacity: { $type: 'number' } }).toArray();
  for (const d of docs as Document[]) {
    const value = d['capacity'] as number;
    report.capacityWrapped.push({ id: String(d['_id']), title: String(d['title']), value });
    if (write)
      await events.updateOne(
        { _id: d['_id'] as ObjectId, version: d['version'] as number },
        {
          $set: { capacity: { value } },
          $inc: { version: 1 },
          $currentDate: { updatedAt: true },
        },
      );
  }
  return report;
}
