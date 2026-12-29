import { TASK_KIND_IDENTITY, type TaskKind } from '../domain/task.schema.js';

/** What an ask is grouped by, besides its kind. */
export interface AskScope {
  threadId: string;
  /** The event the message is linked to, when a human or the linker linked it. Never guessed from a subject. */
  eventId?: string;
  /** The task's own text (its title, and notes if any): what the event discriminator is read from. */
  text?: string;
}

/** The kinds whose identity is `event`: the only ones an event discriminator is needed for. */
export type EventIdentifiedKind = {
  [K in TaskKind]: (typeof TASK_KIND_IDENTITY)[K] extends 'event' ? K : never;
}[TaskKind];

/**
 * What separates two asks of one event-identified kind about the SAME event, derived in code from the task's text,
 * never by the model. `''`: the kind is once per event, nothing to separate. `null`: it cannot be determined, and
 * then the ask is NOT merged at event level (it keeps the thread grouping). Every event-identified kind must have a
 * rule here (a missing one does not compile).
 *
 * `submit_form` covers forms at opposite ends of an event: the activation form (before it) and the closing form
 * (after it). Different forms, different deadlines: never one task. Matched on the real wording ("event activation
 * form", mug-activation-form, "Event Closing Form"), and the Portuguese equivalents (none in the stored mail today).
 * Text naming both, or neither ("Event Support Form"), is undetermined.
 */
const ACTIVATION = /\bactivat(?:ion|e)\b|mug-activation-form|\bativa(?:ç|c)(?:ã|a)o\b|\bativar\b/i;
const CLOSING =
  /\bclosing\b|\bclose-out\b|\bencerramento\b|formul(?:á|a)rio de fecho|\bfecho do evento\b/i;

export const EVENT_DISCRIMINATOR = {
  submit_form: (text: string): string | null => {
    const activation = ACTIVATION.test(text);
    const closing = CLOSING.test(text);
    if (activation === closing) return null;
    return activation ? 'activation' : 'closing';
  },
  reimbursement: (): string => '',
} as const satisfies Record<EventIdentifiedKind, (text: string) => string | null>;

const isEventIdentified = (kind: TaskKind): kind is EventIdentifiedKind =>
  TASK_KIND_IDENTITY[kind] === 'event';

/**
 * The event-level group of an ask, or null when it has none: its kind is thread-identified, it is not linked to an
 * event, or the discriminator cannot be determined from its text.
 */
export function eventGroup(kind: TaskKind, scope: AskScope): string | null {
  if (scope.eventId === undefined || !isEventIdentified(kind)) return null;
  const d = EVENT_DISCRIMINATOR[kind](scope.text ?? '');
  if (d === null) return null;
  return `mail:${kind}:event:${scope.eventId.toLowerCase()}${d === '' ? '' : `:${d}`}`;
}

/**
 * THE dedup rule, and the only place it lives: two asks are the same task when they have the same kind about the
 * same EVENT, where the kind's identity is `event` (TASK_KIND_IDENTITY), the asking message is linked to one, and the
 * code-derived discriminator agrees (EVENT_DISCRIMINATOR: the activation form and the closing form are not the same
 * task); otherwise, the same kind in the same THREAD. An event link is never guessed (src/inbox/event-linking.ts).
 *
 * Tasks stored under a thread key before their mail was linked move to the event key only through
 * `tasks apply-events --write` (TasksService.applyEvents), never silently.
 *
 * The key is stored as the task's `idempotencyKey` (a partial unique index), so the rule is also what makes a
 * second extraction of the same ask an update and never a second task.
 */
export function taskKey(kind: TaskKind, scope: AskScope): string {
  return eventGroup(kind, scope) ?? `mail:${kind}:thread:${scope.threadId}`;
}
