import type { MailItem } from '../../domain/mail.schema.js';
import type { MailPayload } from '../../domain/proposal.schema.js';
import type { Question } from '../../domain/telegram.schema.js';
import { questionsFor } from '../note/questions.js';
import { quoteLine, senderLine } from './facts.js';

/**
 * M9, pure: a mail proposal as both surfaces show it, and what its Write does to each item. One proposal per event,
 * one numbered item per fact, each with who said it. Unticked on Write means declined.
 */

export const isLive = (i: MailItem): boolean => !i.closed && !i.dropped;

/** Items still open on the proposal: not closed by a sweep, not dropped by an answer. */
export const liveItems = (p: MailPayload): MailItem[] => p.items.filter(isLive);

/** The questions for items appended to a proposal that already has `offset` items. */
export function questionsForAppended(items: readonly MailItem[], offset: number): Question[] {
  return questionsFor(items).map((q) => ({ ...q, field: q.field + offset }));
}

export interface WriteSplit {
  /** Ticked, answered, and not held: written. */
  write: MailItem[];
  /** Live and not ticked, or dropped by an answer (Neither, No longer, No): declined, never offered again. */
  decline: MailItem[];
  /** Two ticked values for one field: Write is refused until one is unticked. */
  conflict?: string;
}

export function splitForWrite(p: MailPayload): WriteSplit {
  const fresh = p.items.filter((i) => !i.closed);
  const write = fresh.filter((i) => i.confirmed && !i.dropped && !i.heldFor);
  const decline = fresh.filter((i) => !write.includes(i));
  const seen = new Map<string, MailItem>();
  for (const i of write) {
    const k = `${i.key}|${i.refId ?? ''}`;
    const other = seen.get(k);
    if (other && i.key !== 'speakerConfirmed')
      return {
        write,
        decline,
        conflict: `Two values are ticked for one field: "${other.display}" and "${i.display}". Untick one.`,
      };
    seen.set(k, i);
  }
  return { write, decline };
}

export function writeLabel(p: MailPayload): string {
  const s = splitForWrite(p);
  if (s.write.length === 0) return `Decline ${String(s.decline.length)}`;
  return s.decline.length === 0
    ? `Write ${String(s.write.length)}`
    : `Write ${String(s.write.length)}, decline ${String(s.decline.length)}`;
}

const CLOSED_WORDS: Record<NonNullable<MailItem['closed']>, string> = {
  on_record: 'already on the record',
  superseded: 'superseded',
  lapsed: 'lapsed',
};

export function renderMailItems(p: MailPayload): string {
  const out: string[] = [];
  p.items.forEach((i, n) => {
    if (!isLive(i)) return;
    out.push(
      `${String(n + 1)}. ${i.confirmed ? '✓' : '☐'} ${i.display}${i.replaces ? `, replaces ${i.replaces}` : ''}`,
    );
    const [first, ...rest] = i.sources;
    if (first) out.push(`   ${senderLine(first)}: ${quoteLine(first)}`);
    for (const s of rest) out.push(`   also said by ${senderLine(s)}`);
    if (i.heldFor)
      out.push(`   ! the sentence says "${i.heldFor}": asked before anything is written`);
  });
  const closed = p.items.filter((i) => i.closed);
  if (closed.length > 0) {
    out.push('', 'No longer offered:');
    for (const i of closed)
      out.push(
        `- ${i.display}: ${CLOSED_WORDS[i.closed ?? 'lapsed']}${i.closedWhy ? ` (${i.closedWhy})` : ''}`,
      );
  }
  if (p.notes.length > 0) out.push('', ...p.notes);
  if (liveItems(p).length > 0)
    out.push(
      '',
      'Tap a number to confirm it. Write writes what is ticked and declines the rest: a declined value is not offered again.',
    );
  return out.join('\n');
}

export function mailHeadline(label: string, p: MailPayload): string {
  const n = liveItems(p).length;
  return `${label}: ${n === 1 ? 'one thing' : `${String(n)} things`} from your mail`;
}
