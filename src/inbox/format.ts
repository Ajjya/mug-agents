import type { PollReport, RelinkReport } from './inbox.service.js';

/**
 * What `inbox poll` prints. A pure function so the first real run's output is under test:
 *  - a dry run lists what it WOULD store (date, thread id, subject) for in-scope messages only;
 *  - everything else is a COUNT: nothing about a dropped message (no subject, no address, no id) is printed.
 */
/** Messages the per-message deadline stopped are reported on their own: that is time, not the schema. */
const deadlineNote = (r: PollReport): string =>
  r.triageDeadlineStopped > 0
    ? `; stopped at the per-message deadline (TRIAGE_MESSAGE_DEADLINE_MS) ${String(r.triageDeadlineStopped)}`
    : '';

/** One line, for the poll's report, the daily report and the digest: a resync never looks like a normal run. */
export const formatResync = (r: PollReport, why: string): string =>
  `RESYNC, not a normal poll: ${why}. The whole label was listed again: ${String(r.alreadyStored)} already stored and not read again, ${String(r.stored.length)} new.${r.sweepTruncated ? ' It is not finished: the next poll goes on.' : ''}`;

export function formatPollReport(
  r: PollReport,
  options: { dryRun: boolean; label: string },
): string[] {
  const out: string[] = [];
  if (options.dryRun) {
    out.push(
      `DRY RUN: nothing stored, no body fetched, no model called.`,
      '',
      `WOULD STORE AND TRIAGE (${String(r.wouldStore.length)}), label "${options.label}":`,
    );
    for (const w of r.wouldStore) {
      out.push(
        `  ${w.receivedAt.slice(0, 10)}  thread ${w.threadId}  ${w.subject || '(no subject)'}`,
      );
    }
  } else {
    out.push(
      `Stored ${String(r.stored.length)}; already stored ${String(r.alreadyStored)}; triaged ${String(r.triaged)}; triage failed ${String(r.triageFailed)}${deadlineNote(r)}; triage pending ${String(r.triagePending)}${r.triageSkippedExcluded > 0 ? `; left alone (excluded threads) ${String(r.triageSkippedExcluded)}` : ''}.`,
    );
  }
  out.push(
    ...(r.cursorReset ? [formatResync(r, r.cursorReset)] : []),
    `Dropped (not in scope, nothing stored or fetched): ${String(r.dropped)}; excluded threads: ${String(r.droppedExcluded)}; new candidate threads: ${String(r.candidatesRecorded)}; own sent mail skipped: ${String(r.skippedOutbound)}.`,
    formatTaskReconciliation(r.tasks),
    `Cursor: ${r.cursorReset ? 'discarded, see RESYNC above' : r.seededFrom ? `none yet for this transport: read mail received since ${r.seededFrom}. Older mail labelled since the other transport's last poll is not covered: inbox poll --since <date> reads it` : 'what each label gained since the last poll'}.${r.sweepTruncated ? ' A sweep hit its page limit (GMAIL_SWEEP_MAX_PAGES): the rest is picked up by the next poll.' : ''}`,
  );
  const platform = Object.entries(r.platform).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  if (platform.length > 0) {
    const total = platform.reduce((n, [, c]) => n + c, 0);
    out.push(
      `Platform mail (kept, no task, never linked, never pauses a chase): ${String(total)}: ${platform.map(([a, c]) => `${a} ${String(c)}`).join(', ')}.`,
    );
  }
  return out;
}

/**
 * How the triaged messages were decided, and how many reached a model. Counts only: nothing about a message.
 * `reached a model` is the number that matters for cost, time and what leaves the machine.
 */
export function formatTriageRouting(r: PollReport): string[] {
  const d = r.decidedBy;
  const n = (k: keyof typeof d): string => String(d[k]);
  const decided = Object.values(d).reduce((a, b) => a + b, 0);
  return [
    `Intent decided by (${String(decided)} message(s) triaged): List-Unsubscribe ${n('rule_list_unsubscribe')}; calendar part ${n('rule_calendar')}; document-share sender ${n('rule_sender_list')}; platform notice ${n('rule_platform_notice')}; platform relay ${n('rule_relay_sender')}; known speaker ${n('lookup_speaker')}; known contact ${n('lookup_contact')}; model alone ${n('model')}.`,
    `Reached a model: ${String(r.reachedModel)} of ${String(decided + r.triageFailed + r.triageDeadlineStopped)}. Rule/lookup disagreements (earlier decider won, counted not hidden): ${String(r.ruleConflicts)}. Wall-clock: ${(r.elapsedMs / 1000).toFixed(1)}s.`,
  ];
}

/** One line: what reconciling the inbox tasks with the current triage did (or would do). */
export function formatTaskReconciliation(t: PollReport['tasks'], dryRun = false): string {
  return `Inbox tasks: ${dryRun ? 'would raise' : 'raised'} ${String(t.raised)}; ${dryRun ? 'would cancel' : 'cancelled'} ${String(t.cancelled)} (triage no longer calls for them); kept ${String(t.kept)}.`;
}

/**
 * What `inbox relink` prints: the sender phase as one line, then the event phase per rule, every ambiguous message
 * with its candidates (that list is where you learn which alias to add or remove), every identifier that matched
 * nothing, and how many messages no rule spoke for.
 */
export function formatRelink(r: RelinkReport): string[] {
  const would = r.dryRun ? 'would link' : 'linked';
  const e = r.events;
  const linked = e.byRule.thread + e.byRule.external_id + e.byRule.alias;
  const lines = [
    `${r.dryRun ? 'DRY RUN: nothing written. ' : ''}Sender rules: considered ${String(r.considered)} message(s) with no speaker or organisation link: ${r.dryRun ? 'would move' : 'moved'} ${String(r.moved)} (${String(r.byAddress)} by sender address, ${String(r.byThread)} by thread); still unlinked ${String(r.stillUnlinked)} (thread linked to two different senders: ${String(r.threadDisagrees)}); platform senders skipped ${String(r.skippedPlatform)}; excluded threads skipped ${String(r.skippedExcluded)}.`,
    `Event rules: considered ${String(e.considered)} message(s); already linked ${String(e.alreadyLinked)} (by you: ${String(e.manual)}), left as they are.`,
    `  ${would} by thread:      ${String(e.byRule.thread)}`,
    `  ${would} by external id: ${String(e.byRule.external_id)}`,
    `  ${would} by alias:       ${String(e.byRule.alias)}`,
    `  ${would} in all:         ${String(linked)}`,
    `  ambiguous (NOT linked):   ${String(e.ambiguous.length)}`,
    `  still unlinked:           ${String(e.stillUnlinked)}  (no rule spoke: a normal outcome)`,
    `Left without an event, by reason: no_candidate ${String(e.unlinkedReasons.no_candidate)}; ambiguous_two_events ${String(e.unlinkedReasons.ambiguous_two_events)}; ambiguous_thread_mention ${String(e.unlinkedReasons.ambiguous_thread_mention)}.`,
  ];
  if (e.ambiguous.length > 0) {
    lines.push(
      'Ambiguous: two or more candidate events, so no link. Resolve with "inbox link <id> --event <id>", or fix an alias:',
    );
    for (const a of e.ambiguous) {
      lines.push(`  ${a.messageId}  ${a.receivedAt.slice(0, 10)}  [${a.reason}]  ${a.subject}`);
      for (const c of a.candidates)
        lines.push(`      ${c.eventId}  by ${c.rule.padEnd(11)}  ${c.title}`);
    }
  }
  for (const u of e.unusedAliases)
    lines.push(`Alias matched no subject: "${u.alias}" on ${u.eventId} (${u.title})`);
  for (const u of e.unusedExternalIds)
    lines.push(`External id matched no body: "${u.externalId}" on ${u.eventId} (${u.title})`);
  return lines;
}
