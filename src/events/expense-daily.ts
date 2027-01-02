import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExpenseLine, Handover } from '../domain/event.schema.js';
import { noReceiptNote, refusalHelp, reportRefusals } from './expense-guards.js';
import type { makeReport } from './expense-produce.js';
import { centsToText, expenseTotals } from './expense-rules.js';
import { utcToLocal } from './local-time.js';
import { dayMonth, isOver, readiness } from './readiness.js';
import { DraftFileSchema, pendingDraftLines } from './receipt-draft.js';
import { storedHash, type InboxOwner } from './receipt-files.js';
import type { RecordContext } from './record-view.js';

export interface ExpenseDay {
  lines: string[];
  /** A report that could not be made, for a reason that is not a refusal. */
  failed: string[];
  /** By event: how many things refused its report. For the list, which names none of them. */
  refused: Map<string, number>;
}

/**
 * The daily run's expense step: the report of each event that is over, made with `makeReport` as the command makes it.
 *
 * Once, not every morning. What decides is what readiness already says of any output that waits: the rows it was made from
 * are kept with it (`shown`), and compared with the record. No difference, and nothing is made. A difference, and it is
 * made again, beside the earlier files and never over them, and the earlier ones are named for as long as it waits: one
 * of them may have been attached. Recorded as done, nothing is made here again, whatever arrives: the report says that
 * the record and what was attached differ, and a new one is the organiser's to ask for.
 */
export async function expenseDay(
  contexts: readonly RecordContext[],
  d: {
    make: (ctx: RecordContext) => ReturnType<typeof makeReport>;
    /** What the settings do not have, and the form is made without. */
    blank: (ctx: RecordContext) => string[];
    /** The receipt proposals: an unanswered one is a row the report does not have. */
    inbox: readonly InboxOwner[];
    root: string;
    now: Date;
  },
): Promise<ExpenseDay> {
  const out: ExpenseDay = { lines: [], failed: [], refused: new Map() };
  for (const ctx of contexts) {
    // The morning after, not the evening itself: receipts are still coming in.
    const { phase, closedAt } = ctx.event;
    if (phase === 'cancelled' || closedAt !== undefined || !isOver(ctx, d.now)) continue;
    let block: string[];
    try {
      block = await one(ctx, d, out);
    } catch (err) {
      const what = err instanceof Error ? err.message : 'error';
      out.failed.push(`${ctx.event.title}: ${what}`);
      block = ['Expense report: NOT made, for a reason that is not in the record', `  ${what}`];
    }
    if (block.length === 0) continue;
    if (out.lines.length > 0) out.lines.push('');
    out.lines.push(`${ctx.event.title} (${ctx.event._id})`, ...block);
  }
  return out;
}

/**
 * What a receipts draft has that the record has not. A receipt that was only read again is not counted: the same file, or
 * the same issuer, date and total. By the file first, because a photo can be read differently the second time.
 */
function onlyInDraft(eventId: string, lines: readonly ExpenseLine[], root: string): number {
  const path = join(root, 'private', 'events', eventId, 'receipts', 'draft.json');
  if (!existsSync(path)) return 0;
  const draft = DraftFileSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  const kept = new Set(lines.flatMap((l) => (l.receipt ? [storedHash(l.receipt.path, root)] : [])));
  const receipts = draft.receipts.filter((x) => x.sha256 === undefined || !kept.has(x.sha256));
  const pending = pendingDraftLines({ ...draft, receipts }, lines);
  const unread = receipts.filter((x) => x.rows.length === 0).length;
  return pending.lines.length + pending.incomplete + unread;
}

async function one(
  ctx: RecordContext,
  d: Parameters<typeof expenseDay>[1],
  out: ExpenseDay,
): Promise<string[]> {
  const e = ctx.event;
  const lines = e.expenses ?? [];
  const now = readiness(ctx, d.now).find((r) => r.consumer === 'Expense report');
  if (!now) return [];
  const paths = (f: Handover['files']): string[] =>
    [f?.form, f?.receipts].flatMap((p) => (p ? [p] : []));
  const abs = (f: Handover['files']): string[] => paths(f).map((p) => `  ${join(d.root, p)}`);
  const day = (iso: string): string => dayMonth(utcToLocal(iso, ctx.timeZone).day);
  const again = `npm run event -- expense ${e._id} produce`;
  const inDraft = now.state === 'done' ? 0 : onlyInDraft(e._id, lines, d.root);
  const draft =
    inDraft > 0
      ? [
          `  ! NOT in it: ${String(inDraft)} row${inDraft === 1 ? '' : 's'} of a receipts draft you have not accepted: npm run event -- expense ${e._id} accept`,
        ]
      : [];

  if (now.state === 'done')
    return now.changed
      ? [
          `Expense report: attached (recorded ${day(now.on)}), and the record has changed since`,
          ...now.changed.map((c) => `  • ${c}`),
          ...(now.files ? ['  What you attached is as it was:', ...abs(now.files)] : []),
          `  Nothing new is made until you ask: ${again}`,
        ]
      : [];

  const waiting = (h: Handover): string[] => {
    const n = paths(h.files).length;
    const t = expenseTotals(lines);
    const unanswered = d.inbox.filter((o) => o.open && (o.eventId ?? e._id) === e._id).length;
    const [last, ...older] = h.replaced ?? [];
    return [
      `Expense report: produced — ${String(n)} file${n === 1 ? '' : 's'} waiting to attach`,
      ...abs(h.files),
      `  ${String(lines.length)} row${lines.length === 1 ? '' : 's'}, ${centsToText(t.reimbursableCents)} ${t.currency ?? ''}. Once attached: npm run event -- produced ${e._id} --what expense_report`,
      ...d.blank(ctx).map((m) => `  ! Left blank on the form: ${m}, in .env. Then: ${again}`),
      ...(unanswered > 0
        ? [
            `  ! NOT in it: ${String(unanswered)} receipt${unanswered === 1 ? '' : 's'} you sent the bot, waiting for your answer there`,
          ]
        : []),
      ...draft,
      ...lines.flatMap((l, i) => {
        const note = noReceiptNote(l);
        return [...(l.reasons ?? []), ...(note ? [note] : [])].map(
          (f) => `  ! row ${String(i + 1)}, ${l.merchant}: ${f}`,
        );
      }),
      ...(last
        ? [
            `  Made again on ${day(h.at)}. If you had attached the one from ${day(last.at)}${older.length > 0 ? ` (or one of ${String(older.length)} before it)` : ''}, MongoDB has other files than these. That one is as it was:`,
            ...abs(last.files),
          ]
        : []),
    ];
  };

  const recorded = (e.produced ?? []).some((p) => p.output === 'expense_report');
  const held = (e.handovers ?? []).find((h) => h.output === 'expense_report');
  if (held && (recorded || (now.state === 'produced' && now.changed.length === 0))) {
    const gone = paths(held.files).filter((p) => !existsSync(join(d.root, p)));
    const wrong = reportRefusals(e._id, lines, d.root);
    return [
      ...waiting(held),
      ...(gone.length > 0 ? [`  ! Not there any more: ${gone.join(', ')}. Again: ${again}`] : []),
      ...(now.state === 'produced' && now.changed.length > 0
        ? [`  ! The record has changed since (${now.changed.join('; ')}). Again: ${again}`]
        : []),
      ...wrong.map((w) => `  ! Since it was made: ${w}`),
      ...refusalHelp(e._id, wrong).map((h) => `  ${h}`),
    ];
  }

  const { report, handover, signature } = await d.make(ctx);
  if (!handover) {
    out.refused.set(e._id, report.refusals.length);
    return [
      'Expense report: not produced',
      ...report.refusals.map((r) => `  • ${r}`),
      ...refusalHelp(e._id, report.refusals).map((h) => `  ${h}`),
      ...draft,
      ...(held
        ? [
            '  The one made earlier is as it was, and is not what the record says now:',
            ...abs(held.files),
          ]
        : []),
    ];
  }
  return [
    ...waiting(handover),
    ...(now.state === 'produced' ? [`  What changed: ${now.changed.join('; ')}`] : []),
    ...(signature ? [`  ${signature}`] : []),
  ];
}
