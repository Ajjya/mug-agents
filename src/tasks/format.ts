import type { Task } from '../domain/task.schema.js';
import { TASK_KINDS } from '../domain/task.schema.js';
import type { AskingMessage } from './task-mail.js';
import type { ApplyEventsReport, ExtractReport } from './tasks.service.js';

export function formatDay(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(iso));
}

const pct = (n: number, of: number): string =>
  of === 0 ? '0%' : `${String(Math.round((100 * n) / of))}%`;

export function formatExtractReport(r: ExtractReport): string {
  const s = String;
  const lines = [
    r.dryRun ? 'DRY RUN: nothing written (--write to apply).' : 'Written.',
    `Messages: ${s(r.considered)} stored; not action_required ${s(r.notActionRequired)}; broadcast (you are in neither To nor Cc) ${s(r.broadcast)}; extracted by an earlier run ${s(r.alreadyExtracted)}; examined now ${s(r.examined)} (no task in ${s(r.messagesWithNoTask)}); failed ${s(r.failed.length)}; left for the next run ${s(r.notReached)}${r.since === undefined ? '' : `; received before ${r.since.slice(0, 10)}, left unextracted ${s(r.olderThanSince)}`}.`,
    `Asks: ${s(r.asks)} (one per kind per message). By kind: ${
      TASK_KINDS.filter((k) => r.byKind[k] > 0)
        .map((k) => `${k} ${s(r.byKind[k])}`)
        .join(', ') || 'none'
    }. other: ${s(r.byKind.other)} (${pct(r.byKind.other, r.asks)}).`,
    `Tasks: new ${s(r.tasks.new)}; asked again ${s(r.tasks.askedAgain)}${r.tasks.askedAgainAfterClosed > 0 ? ` (${s(r.tasks.askedAgainAfterClosed)} of them after you closed the task: left closed)` : ''}; already counted ${s(r.tasks.unchanged)}.`,
    `Due dates: ${s(r.dated)} of the tasks this run touched have one. Deadlines dropped because they were not next to their ask: ${s(r.droppedDue.length)}.`,
  ];
  if (r.unresolved.length > 0) {
    lines.push(
      `Deadline words that could not be resolved (${s(r.unresolved.length)}): the task has no date.`,
    );
    for (const u of r.unresolved) lines.push(`  "${u.expression}" (${u.reason})`);
  }
  if (r.droppedDue.length > 0) {
    lines.push('Dropped deadlines (in another sentence than the ask):');
    for (const d of r.droppedDue) lines.push(`  "${d}"`);
  }
  if (r.failed.length > 0) {
    lines.push('Failed (tried again next run):');
    for (const f of r.failed) lines.push(`  ${f.gmailId}: ${f.reason}`);
  }
  lines.push(
    `Linked to an event: ${s(r.linkedToEvent)} of the messages examined. Grouping by event instead of thread would merge ${s(r.wouldMergeIfByEvent)} more.`,
    `Model calls: ${s(r.calls)}; ${s(r.seconds)} s.`,
  );
  return lines.join('\n');
}

const clip = (text: string, n: number): string => {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

export function formatTaskRow(t: Task, timeZone: string): string {
  const due = t.dueAt
    ? formatDay(t.dueAt, timeZone)
    : t.dueExpression
      ? `"${clip(t.dueExpression, 20)}"?`
      : '—';
  const what = t.kind ?? t.source;
  const asked =
    (t.askedCount ?? 0) > 1 && t.lastAskedAt
      ? `  (asked ${String(t.askedCount)} times, last ${formatDay(t.lastAskedAt, timeZone)})`
      : '';
  return `${t._id}  ${t.status.padEnd(9)} ${due.padEnd(12)} ${what.padEnd(26)} ${clip(t.title, 90)}${asked}`;
}

export function formatTaskDetail(
  t: Task,
  asked: readonly AskingMessage[],
  timeZone: string,
): string {
  const lines = [
    `${t._id}  ${t.status}${t.cancelledReason ? ` (${t.cancelledReason})` : ''}`,
    `  ${t.title}`,
    `  source: ${t.source}${t.kind ? `, kind ${t.kind}` : ''}${t.relatedEventId ? `, event ${t.relatedEventId}` : ''}`,
  ];
  if (t.dueAt) {
    lines.push(
      `  due: ${formatDay(t.dueAt, timeZone)}, from "${t.dueExpression ?? ''}" against the ${t.dueResolvedFrom === 'event' ? "event's" : "message's"} date`,
    );
  } else if (t.dueExpression) lines.push(`  due: none (could not resolve "${t.dueExpression}")`);
  else lines.push('  due: none');
  if (t.source === 'mail') {
    lines.push(`  asked ${String(t.askedCount ?? 0)} time(s), newest first:`);
    for (const m of asked) {
      lines.push(
        `    ${formatDay(m.receivedAt, timeZone)}  ${m.from}: ${clip(m.subject, 90)}  [${m.gmailId}]`,
      );
    }
    const missing = (t.sourceMessageIds ?? []).length - asked.length;
    if (missing > 0) lines.push(`    (${String(missing)} message(s) no longer stored)`);
  }
  return lines.join('\n');
}

/** What `tasks apply-events` prints: every merge with the titles it folds, every date gained, the counts. */
export function formatApplyEvents(r: ApplyEventsReport): string[] {
  const w = r.dryRun ? 'would ' : '';
  const lines = [
    `${r.dryRun ? 'DRY RUN: nothing written (--write to apply). ' : ''}${String(r.mailTasks)} task(s) from mail; ${String(r.linkedToEvent)} with asking mail linked to an event.`,
    `Dedup by event: ${w}merge ${String(r.absorbed)} task(s) into ${String(r.merges.length)}; ${w}re-key ${String(r.rekeyed)} without merging; linked but thread-identified (never merged) ${String(r.threadIdentified)}; closed tasks left alone ${String(r.closedLeftAlone)}.`,
  ];
  for (const m of r.merges) {
    lines.push(
      `  ${m.kind} for event ${m.eventId}: ${String(m.absorbedIds.length + 1)} task(s) -> ${m.survivorId}`,
    );
    for (const t of m.titles) lines.push(`      - ${t}`);
  }
  if (r.undetermined.length > 0)
    lines.push(
      `Not merged, which form (or discriminator) could not be read from the task's text: ${r.undetermined.join(', ')}`,
    );
  if (r.blockedByClosed.length > 0)
    lines.push(
      `Left alone, a closed task already holds their event key: ${r.blockedByClosed.join(', ')}`,
    );
  if (r.sourcesDisagree.length > 0)
    lines.push(
      `Left alone, their asking mail is linked to two events: ${r.sourcesDisagree.join(', ')}`,
    );
  lines.push(
    `Dates from the event: ${String(r.gainedDate.length)} undated task(s) ${r.dryRun ? 'would gain' : 'gained'} a date; undated open tasks ${String(r.undatedBefore)} -> ${String(r.undatedAfter)}.`,
  );
  for (const g of r.gainedDate) lines.push(`  ${g.taskId}  "${g.expression}" -> ${g.dueAt}`);
  for (const u of r.stillUnresolved)
    lines.push(`  still undated ${u.taskId}  "${u.expression}" (${u.reason})`);
  return lines;
}
