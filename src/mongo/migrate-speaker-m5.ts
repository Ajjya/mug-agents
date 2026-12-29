import type { Collection, Document, ObjectId } from 'mongodb';

/**
 * M5, one-off and idempotent, on the raw `speakers` collection (the schema no longer accepts the old fields, so this
 * cannot go through the repository):
 *  - `bio` is renamed `searchSummary`: it is the organiser's summary used to find speakers, and the published bio is
 *    now the event's `speakers[].aboutTheAuthor`. A document holding both with different values is reported and
 *    left untouched: nothing is silently preferred.
 *  - `photoUrl` is removed. It held a value only on smoke-test speakers; a speaker's photo is now a file on the event.
 */
export interface SpeakerM5Report {
  bioRenamed: { id: string; name: string }[];
  photoUrlRemoved: { id: string; name: string; value: string }[];
  conflicts: { id: string; name: string }[];
  written: boolean;
}

export async function migrateSpeakersM5(
  speakers: Collection,
  { write }: { write: boolean },
): Promise<SpeakerM5Report> {
  const report: SpeakerM5Report = {
    bioRenamed: [],
    photoUrlRemoved: [],
    conflicts: [],
    written: write,
  };
  const docs = await speakers
    .find({ $or: [{ bio: { $exists: true } }, { photoUrl: { $exists: true } }] })
    .toArray();
  for (const d of docs as Document[]) {
    const id = String(d['_id']);
    const name = String(d['name']);
    const set: Document = {};
    const unset: Document = {};
    if (d['bio'] !== undefined) {
      if (d['searchSummary'] !== undefined && d['searchSummary'] !== d['bio']) {
        report.conflicts.push({ id, name });
        continue;
      }
      set['searchSummary'] = d['bio'] as unknown;
      unset['bio'] = '';
      report.bioRenamed.push({ id, name });
    }
    if (d['photoUrl'] !== undefined) {
      unset['photoUrl'] = '';
      report.photoUrlRemoved.push({ id, name, value: String(d['photoUrl']) });
    }
    if (write) {
      await speakers.updateOne(
        { _id: d['_id'] as ObjectId, version: d['version'] as number },
        {
          ...(Object.keys(set).length > 0 ? { $set: set } : {}),
          $unset: unset,
          $inc: { version: 1 },
          $currentDate: { updatedAt: true },
        },
      );
    }
  }
  return report;
}
