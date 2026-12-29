import type { Db } from 'mongodb';
import type { NotePayload, ProposalInput, ProposalState } from '../domain/proposal.schema.js';
import type { NoteState } from '../domain/telegram.schema.js';
import { pathsOf } from '../intake/note/apply.js';
import { MongoProposalsRepository } from '../intake/proposals.repository.js';
import { MongoLedger, type LedgerChange } from '../record/ledger.js';
import { leaves, type WriteSource } from '../record/provenance.js';
import { MongoEventsRepository } from '../repositories/events.repository.js';
import {
  MongoTelegramMessagesRepository,
  MongoTelegramNotesRepository,
} from '../repositories/telegram.repository.js';

/**
 * M7, one-off and idempotent: M6's `telegram_notes` become proposals, so a note pending on Telegram today keeps
 * working, now also on the page. Nothing is deleted: `telegram_notes` stays as it is (the M6 sources on the record
 * name its ids, and the page reads them there). Each note's Telegram message is recorded as showing version 0, so the
 * bot's sync redraws it once with the new buttons; its old buttons answer "Unknown note." until then.
 */
export interface TelegramNotesReport {
  migrated: { noteId: string; proposalId: string; state: ProposalState }[];
  skipped: number;
  written: boolean;
}

const STATE: Record<NoteState, ProposalState> = {
  pending: 'pending',
  awaiting_title: 'awaiting_title',
  written: 'written',
  cancelled: 'cancelled',
};

export async function migrateTelegramNotes(
  db: Db,
  { write }: { write: boolean },
): Promise<TelegramNotesReport> {
  const notes = new MongoTelegramNotesRepository(db);
  const proposals = new MongoProposalsRepository(db);
  const messages = new MongoTelegramMessagesRepository(db);
  const report: TelegramNotesReport = { migrated: [], skipped: 0, written: write };
  const migrated = new Set(
    (await proposals.list()).flatMap((p) =>
      p.origin.surface === 'migrated' ? [p.origin.noteId] : [],
    ),
  );
  let after: string | undefined;
  do {
    const page = await notes.findMany({ limit: 200, ...(after ? { after } : {}) });
    for (const n of page.items) {
      if (migrated.has(n._id)) {
        report.skipped++;
        continue;
      }
      const payload: NotePayload = {
        kind: 'note',
        text: n.text,
        receivedAt: n.receivedAt,
        candidates: n.candidates,
        ...(n.candidateAt !== undefined ? { candidateAt: n.candidateAt } : {}),
        ...(n.newEventTitle ? { newEventTitle: n.newEventTitle, forNewEvent: !n.eventId } : {}),
        ...(n.extraction ? { extraction: n.extraction } : {}),
        fields: n.fields,
        ...(n.questions ? { questions: n.questions } : {}),
        notes: n.notes,
        choosingEvent: n.state === 'pending' && !n.eventId && !n.newEventTitle,
        ...(n.state === 'awaiting_title' ? { titleAskedOn: 'telegram' as const } : {}),
      };
      const input: ProposalInput = {
        producer: 'note',
        state: STATE[n.state],
        origin: { surface: 'migrated', noteId: n._id },
        payload,
        ...(n.eventId ? { eventId: n.eventId } : {}),
        ...(n.baseVersion ? { baseVersion: n.baseVersion } : {}),
        history: [
          { at: n.receivedAt, surface: 'telegram', what: 'note received (M6)' },
          ...(n.writtenAt
            ? [{ at: n.writtenAt, surface: 'telegram' as const, what: 'written (M6)' }]
            : []),
        ],
      };
      if (write) {
        const p = await proposals.insert(input);
        if (n.replyMessageId !== undefined) await messages.shown(p._id, n.replyMessageId, 0);
        report.migrated.push({ noteId: n._id, proposalId: p._id, state: p.state });
      } else report.migrated.push({ noteId: n._id, proposalId: '(dry run)', state: input.state });
    }
    after = page.nextCursor;
  } while (after);
  return report;
}

/**
 * M7, one-off and idempotent: the record of an M6 note that was written, put in the ledger. Only what the note itself
 * recorded: its confirmed fields (M6: "confirmed fields are written, nothing else"), each field's span, and when it was
 * written. The values are read from the event only if nothing has written to it since: its version is the note's base
 * version plus one, and it was last updated at the note's write. Otherwise, and for any field whose path the note does
 * not determine (a talk's, a speaker's), the note is skipped, with the reason, and its values stay unsourced.
 *
 * The entry says `via: 'migration'`; `at` is the note's write; the entry's own createdAt is when it was recorded.
 * The value before is not recorded: the note never stored it. Organisations a note created are not covered: the note
 * did not record their ids.
 */
export interface M6LedgerReport {
  recorded: { noteId: string; eventId: string; versionAfter: number; paths: string[] }[];
  skipped: { noteId: string; why: string }[];
  written: boolean;
}

/** An event's last write and a note's writtenAt: the same write, within this. */
const SAME_WRITE_MS = 2000;

export async function ledgerM6Writes(
  db: Db,
  { write }: { write: boolean },
): Promise<M6LedgerReport> {
  const notes = new MongoTelegramNotesRepository(db);
  const events = new MongoEventsRepository(db);
  const proposals = new MongoProposalsRepository(db);
  const ledger = new MongoLedger(db);
  const report: M6LedgerReport = { recorded: [], skipped: [], written: write };
  const migrated = new Map(
    (await proposals.list()).flatMap((p) =>
      p.origin.surface === 'migrated' ? [[p.origin.noteId, p._id] as const] : [],
    ),
  );
  let after: string | undefined;
  do {
    const page = await notes.findMany({ limit: 200, ...(after ? { after } : {}) });
    for (const n of page.items) {
      if (n.state !== 'written') continue;
      const skip = (why: string): void => void report.skipped.push({ noteId: n._id, why });
      if (!n.eventId || !n.baseVersion || !n.writtenAt) {
        skip('the note does not record its event, base version or write time');
        continue;
      }
      const versionAfter = n.baseVersion + 1;
      if (
        (await ledger.forEntity('event', n.eventId)).some((x) => x.versionAfter === versionAfter)
      ) {
        skip(`already in the ledger (event version ${String(versionAfter)})`);
        continue;
      }
      const e = await events.findById(n.eventId);
      if (!e) {
        skip('its event is gone');
        continue;
      }
      if (
        e.version !== versionAfter ||
        Math.abs(Date.parse(e.updatedAt) - Date.parse(n.writtenAt)) > SAME_WRITE_MS
      ) {
        skip(
          `the event changed after the note's write (now version ${String(e.version)}): its values cannot be read back`,
        );
        continue;
      }
      const chosen = n.fields.filter((f) => f.confirmed && !f.dropped);
      const now = leaves(e);
      const changes: LedgerChange[] = [];
      let undetermined: string | undefined;
      for (const f of chosen) {
        const paths = pathsOf(f, undefined, undefined);
        if (paths.length === 0) {
          undetermined = f.key;
          break;
        }
        const source: WriteSource = { kind: 'telegram', noteId: n._id, quote: f.span };
        for (const p of paths)
          for (const [k, v] of now)
            if ((k === p || k.startsWith(`${p}.`)) && !changes.some((c) => c.path === k))
              changes.push({ path: k, after: v, source });
      }
      if (undetermined) {
        skip(`the note does not record where its "${undetermined}" field was written`);
        continue;
      }
      if (changes.length === 0) {
        skip('no confirmed field with a value on the event');
        continue;
      }
      const proposalId = migrated.get(n._id);
      if (write)
        await ledger.record({
          entity: 'event',
          entityId: e._id,
          versionBefore: n.baseVersion,
          versionAfter,
          at: n.writtenAt,
          via: 'migration',
          ...(proposalId ? { proposalId } : {}),
          changes,
        });
      report.recorded.push({
        noteId: n._id,
        eventId: e._id,
        versionAfter,
        paths: changes.map((c) => c.path),
      });
    }
    after = page.nextCursor;
  } while (after);
  return report;
}
