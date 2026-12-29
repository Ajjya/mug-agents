import type { InboundMessage } from '../domain/inbox.schema.js';
import type { Task } from '../domain/task.schema.js';

/**
 * The task a message's CURRENT triage calls for, or null. Triage changes nothing in the domain (spec 7.3): it
 * raises a task for a human when something needs a decision (an acceptance, a decline, material, a failed
 * classification). `needs_human` raises NOTHING: it has never been measured (it is false on every golden file),
 * and work is not raised from an unmeasured signal (M4c spec, section 4). A title never carries text a model or a sender wrote beyond the sender's name.
 * `summary` undefined means triage failed.
 */
export function inboxTaskTitle(
  m: Pick<InboundMessage, 'from'>,
  summary: InboundMessage['triage'],
): string | null {
  // Platform mail is data waiting for a parser, never correspondence: no task, whatever the summary says.
  if (summary?.intent === 'platform_notification') return null;
  const who = m.from.name?.trim() || m.from.address;
  if (!summary) return `Read the reply from ${who}: triage could not classify it`;
  if (summary.sentiment_decision === 'accepts')
    return `${who} appears to accept: confirm their status yourself`;
  if (summary.sentiment_decision === 'declines')
    return `${who} appears to decline: confirm and update their status yourself`;
  if (summary.sentiment_decision === 'sends_material') return `${who} sent material: check it`;
  return null;
}

/** The title an earlier version raised from `needs_human`; such a task is cancelled with its own reason. */
export const NEEDS_HUMAN_TITLE_SUFFIX = ': triage asked for a human';
export const NEEDS_HUMAN_CANCEL_REASON =
  'the needs_human flag was unmeasured and is being redefined: it no longer raises a task';

/** The idempotency key of the task a message raises: one message, at most one live task. */
export const inboxTaskKey = (gmailId: string): string => `inbound:${gmailId}`;

/** What the current triage is, in enum values only, for a cancellation reason. */
export function triageLabel(summary: InboundMessage['triage']): string {
  if (!summary) return 'triage failed';
  return `${summary.intent}/${summary.sentiment_decision}${summary.needs_human ? ', needs_human' : ''}`;
}

export interface TaskReconciliation {
  /** Live tasks the current triage no longer calls for, with the reason they are cancelled. */
  cancel: { id: string; reason: string }[];
  /** Raise a task with this title (the current triage calls for one, and none stands or was done). */
  raise: string | null;
  /** Live tasks that still match. */
  kept: number;
}

/**
 * Brings a message's tasks in line with its current triage. Only LIVE tasks (open, doing) are touched:
 *  - one whose title the triage still produces is kept;
 *  - any other is cancelled, the reason saying the triage changed (and to what);
 *  - a task is raised when the triage calls for one and none with that title is live, or was DONE: a human
 *    who finished "X sent material: check it" is not asked again because the message was re-triaged.
 * Done and cancelled tasks are history and never change. Running it twice changes nothing the second time.
 */
export function reconcileInboxTasks(
  existing: readonly Pick<Task, '_id' | 'title' | 'status'>[],
  desired: string | null,
  /** The current triage, as {@link triageLabel} gives it. */
  triageNow: string,
): TaskReconciliation {
  const live = existing.filter((t) => t.status === 'open' || t.status === 'doing');
  const cancel: TaskReconciliation['cancel'] = [];
  let kept = 0;
  for (const t of live) {
    if (t.title === desired && kept === 0) kept++;
    else
      cancel.push({
        id: t._id,
        reason:
          t.title === desired
            ? 'a duplicate of another open task for the same message'
            : t.title.endsWith(NEEDS_HUMAN_TITLE_SUFFIX)
              ? NEEDS_HUMAN_CANCEL_REASON
              : `triage changed (now ${triageNow}): the message ${desired === null ? 'no longer calls for a task' : 'now calls for a different task'}`,
      });
  }
  const done = existing.some((t) => t.status === 'done' && t.title === desired);
  return { cancel, raise: desired !== null && kept === 0 && !done ? desired : null, kept };
}
