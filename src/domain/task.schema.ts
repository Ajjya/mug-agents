import { z } from 'zod';
import { documentShape, entityId, isoDate, nonEmpty } from './common.js';

export const TASK_STATUSES = ['open', 'doing', 'done', 'cancelled'] as const;
/** `mail`: extracted from a received message (M4c). */
export const TASK_SOURCES = ['manual', 'agent', 'mail'] as const;
/**
 * M4c: the closed set a task from mail is grouped by. Free text cannot be grouped; a kind can. `other` is allowed
 * and reported, so a set that is wrong shows instead of hiding.
 */
export const TASK_KINDS = [
  'submit_form',
  'publish_or_edit_event_page',
  'confirm_meeting_time',
  'provide_speaker_material',
  'provide_information',
  'logistics_response',
  'account_or_access',
  'swag_or_shipment',
  'reimbursement',
  'other',
] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

/**
 * M4d: what makes two asks of a kind the SAME task, once mail is linked to events.
 *  - `event`: the ask exists once per event, however many threads repeat it (a closing form, an activation form,
 *    an expense report: all `submit_form` or `reimbursement`). Asks about the same event merge into one task.
 *  - `thread`: different asks share the kind (two questions are both `provide_information`), so only the same
 *    thread is the same task. The event link is still recorded, and still dates the task; it never merges it.
 * Every kind has one, chosen here, explicitly: there is no default. A kind missing from this table does not compile
 * (`satisfies`), and if one slipped through anyway, loading this module throws.
 */
export const TASK_KIND_IDENTITIES = ['event', 'thread'] as const;
export type TaskKindIdentity = (typeof TASK_KIND_IDENTITIES)[number];
export const TASK_KIND_IDENTITY = {
  submit_form: 'event',
  publish_or_edit_event_page: 'thread',
  confirm_meeting_time: 'thread',
  provide_speaker_material: 'thread',
  provide_information: 'thread',
  logistics_response: 'thread',
  account_or_access: 'thread',
  swag_or_shipment: 'thread',
  reimbursement: 'event',
  other: 'thread',
} as const satisfies Record<TaskKind, TaskKindIdentity>;

/** Throws unless every kind has exactly one identity in the table (and the table names no unknown kind). */
export function assertEveryKindHasIdentity(
  kinds: readonly string[],
  table: Readonly<Record<string, string>>,
): void {
  const missing = kinds.filter(
    (k) => !(TASK_KIND_IDENTITIES as readonly string[]).includes(table[k] ?? ''),
  );
  const unknown = Object.keys(table).filter((k) => !kinds.includes(k));
  if (missing.length > 0 || unknown.length > 0) {
    throw new Error(
      `TASK_KIND_IDENTITY must give every task kind an identity ('event' or 'thread'), and only those: missing ${JSON.stringify(missing)}, unknown ${JSON.stringify(unknown)}`,
    );
  }
}
assertEveryKindHasIdentity(TASK_KINDS, TASK_KIND_IDENTITY);
/** Where a due date was resolved from: the asking message's own date, or the linked event's. */
export const DUE_RESOLVED_FROM = ['message', 'event'] as const;

const taskBase = z
  .object({
    title: nonEmpty,
    /** Detail for the person doing it (a suggestion, never a drafted message). */
    notes: z.string().optional(),
    owner: nonEmpty,
    dueAt: isoDate.optional(),
    status: z.enum(TASK_STATUSES),
    /** Why it was cancelled. Required by every write that cancels (see {@link cancellationRule}). */
    cancelledReason: nonEmpty.optional(),
    source: z.enum(TASK_SOURCES),
    relatedEventId: entityId.optional(),
    relatedSpeakerId: entityId.optional(),
    /** Which planner milestone (e.g. 'T-4w') the task belongs to. Part of the idempotency key. */
    milestoneKey: nonEmpty.optional(),
    // ---- M4c, a task from mail (source `mail`); see {@link mailTaskRule} ----
    kind: z.enum(TASK_KINDS).optional(),
    /** Gmail ids of every message that asked, NEWEST first. */
    sourceMessageIds: z.array(nonEmpty).min(1).optional(),
    /** How many messages asked: the length of `sourceMessageIds`. */
    askedCount: z.number().int().min(1).optional(),
    lastAskedAt: isoDate.optional(),
    /** The words of the message that gave the deadline, verbatim. Kept when they could not be resolved. */
    dueExpression: nonEmpty.max(120).optional(),
    dueResolvedFrom: z.enum(DUE_RESOLVED_FROM).optional(),
    /** The dedup key (src/tasks/dedup.ts). Unique where present (a partial index). */
    idempotencyKey: nonEmpty.optional(),
  })
  .strict();

/**
 * A write that cancels a task says why, in the same write. Enforced on the input and the PATCH (a patch cannot see
 * the stored task, so the rule cannot be "only for tasks from mail": every cancellation carries a reason). Not on
 * the stored document: a task cancelled before the field existed must still read.
 */
function cancellationRule(
  value: { status?: string | undefined; cancelledReason?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if (value.status === 'cancelled' && value.cancelledReason === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['cancelledReason'],
      message: 'is required when a task is cancelled',
    });
  }
}

/**
 * A task from mail carries its grouping and its source: kind, key, every asking message, and a count that matches
 * them. A due date says what it was resolved from, and from which words.
 */
function mailTaskRule(value: z.infer<typeof taskBase>, ctx: z.RefinementCtx): void {
  if (value.source === 'mail') {
    for (const f of [
      'kind',
      'idempotencyKey',
      'sourceMessageIds',
      'askedCount',
      'lastAskedAt',
    ] as const) {
      if (value[f] === undefined) {
        ctx.addIssue({ code: 'custom', path: [f], message: 'is required on a task from mail' });
      }
    }
    if (
      value.sourceMessageIds !== undefined &&
      value.askedCount !== undefined &&
      value.askedCount !== value.sourceMessageIds.length
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['askedCount'],
        message: 'must equal the number of sourceMessageIds',
      });
    }
  }
  if (
    value.dueResolvedFrom !== undefined &&
    (value.dueAt === undefined || value.dueExpression === undefined)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['dueResolvedFrom'],
      message: 'is set only with the dueAt it resolved and the dueExpression it came from',
    });
  }
}

export const TaskStatusSchema = taskBase.shape.status;
export const TaskInputSchema = taskBase.superRefine(cancellationRule).superRefine(mailTaskRule);
export const TaskSchema = taskBase.extend(documentShape);
/** `source` records who created the task and is immutable. */
export const TaskPatchSchema = taskBase
  .omit({ source: true })
  .partial()
  .superRefine(cancellationRule);

export type TaskStatus = (typeof TASK_STATUSES)[number];
export type TaskSource = (typeof TASK_SOURCES)[number];
export type TaskInput = z.infer<typeof TaskInputSchema>;
export type Task = z.infer<typeof TaskSchema>;
export type TaskPatch = z.infer<typeof TaskPatchSchema>;
