import type { EntityId } from '../domain/common.js';
import {
  type Task,
  type TaskInput,
  type TaskKind,
  type TaskPatch,
  TASK_KINDS,
  TASK_KIND_IDENTITY,
} from '../domain/task.schema.js';
import type { EventsRepository } from '../repositories/events.repository.js';
import type { TasksRepository } from '../repositories/tasks.repository.js';
import { eventGroup, taskKey } from './dedup.js';
import { resolveDue } from './due.js';
import type { ExtractedTask, TaskExtractor } from './extract.js';
import type { AskingMessage, MailForTasks, TaskMail } from './task-mail.js';

/** The start of the reason a task folded into another by `tasks apply-events` is cancelled with. */
export const MERGED_PREFIX = 'merged into ';

/** The owner every task from mail is raised for: the organiser, as the inbox's own tasks are. */
export const MAIL_TASK_OWNER = 'organiser';

/** One ask, as one message makes it: the first span of its kind in that message, and a deadline if it has one. */
export interface Ask {
  kind: TaskKind;
  gmailId: string;
  receivedAt: string;
  title: string;
  key: string;
  eventId?: string;
  due?:
    | { expression: string; dueAt: string; from: 'message' | 'event' }
    | { expression: string; unresolved: 'no linked event' | 'not understood' };
}

export type MergeChange = 'new' | 'asked_again' | 'unchanged';

/**
 * Folds one ask into the task its key names (or none yet). Pure. The same message twice changes nothing; a newer
 * ask becomes the title, moves `lastAskedAt`, and its deadline replaces the older one; an older ask is appended
 * and changes neither. A reminder with no deadline never erases a deadline already known. The status is never
 * touched: nothing reads the organiser's replies, so being asked again does not reopen a task they closed.
 */
export function mergeAsk(
  task: TaskInput | undefined,
  ask: Ask,
): { change: MergeChange; next: TaskInput } {
  const dueFields = (a: Ask): Partial<TaskInput> =>
    a.due === undefined
      ? {}
      : 'unresolved' in a.due
        ? { dueExpression: a.due.expression }
        : { dueAt: a.due.dueAt, dueExpression: a.due.expression, dueResolvedFrom: a.due.from };
  if (task === undefined) {
    return {
      change: 'new',
      next: {
        title: ask.title,
        owner: MAIL_TASK_OWNER,
        status: 'open',
        source: 'mail',
        kind: ask.kind,
        idempotencyKey: ask.key,
        sourceMessageIds: [ask.gmailId],
        askedCount: 1,
        lastAskedAt: ask.receivedAt,
        ...(ask.eventId ? { relatedEventId: ask.eventId } : {}),
        ...dueFields(ask),
      },
    };
  }
  const ids = task.sourceMessageIds ?? [];
  if (ids.includes(ask.gmailId)) return { change: 'unchanged', next: task };
  const newer = task.lastAskedAt === undefined || ask.receivedAt >= task.lastAskedAt;
  const sourceMessageIds = newer ? [ask.gmailId, ...ids] : [...ids, ask.gmailId];
  const next: TaskInput = {
    ...task,
    sourceMessageIds,
    askedCount: sourceMessageIds.length,
    ...(newer ? { title: ask.title, lastAskedAt: ask.receivedAt } : {}),
  };
  if (ask.due !== undefined && (newer || task.dueAt === undefined)) {
    const resolved = !('unresolved' in ask.due);
    // An unresolved newer deadline does not erase a resolved one: the task keeps the date it had.
    if (resolved || task.dueAt === undefined) {
      delete next.dueAt;
      delete next.dueResolvedFrom;
      Object.assign(next, dueFields(ask));
    }
  }
  if (ask.eventId && next.relatedEventId === undefined) next.relatedEventId = ask.eventId;
  return { change: 'asked_again', next };
}

export interface ExtractReport {
  dryRun: boolean;
  considered: number;
  notActionRequired: number;
  broadcast: number;
  alreadyExtracted: number;
  /** Admitted by the gate and not yet extracted, beyond --limit: left for the next run. */
  notReached: number;
  /** Admitted, not yet extracted, and received before --since: left unextracted (nothing is lost by waiting). */
  olderThanSince: number;
  since?: string;
  examined: number;
  failed: { gmailId: string; reason: string }[];
  messagesWithNoTask: number;
  /** Asks after folding a message's same-kind asks into one (one message counts once per kind). */
  asks: number;
  byKind: Record<TaskKind, number>;
  tasks: { new: number; askedAgain: number; unchanged: number; askedAgainAfterClosed: number };
  dated: number;
  unresolved: { expression: string; reason: string }[];
  /** Deadlines the model gave that were not next to their ask's sentence (the adjacency rule): dropped. */
  droppedDue: string[];
  /** Messages examined that are linked to an event (none are today: linking is the organiser's). */
  linkedToEvent: number;
  /** Tasks that would fold into another if grouped by (kind, linked event) instead of (kind, thread). */
  wouldMergeIfByEvent: number;
  calls: number;
  seconds: number;
}

/** What `tasks apply-events` did (or, in a dry run, would do). */
export interface ApplyEventsReport {
  dryRun: boolean;
  mailTasks: number;
  /** Mail tasks whose asking messages are linked to exactly one event (all that are linked agree). */
  linkedToEvent: number;
  /** Asking messages linked to two different events: left alone, listed. */
  sourcesDisagree: string[];
  merges: {
    eventId: string;
    kind: string;
    survivorId: string;
    absorbedIds: string[];
    titles: string[];
  }[];
  /** Tasks folded into another (cancelled with a "merged into" reason). */
  absorbed: number;
  /** Tasks whose key moved from thread to event without merging. */
  rekeyed: number;
  /** Linked to an event, but of a kind whose identity is `thread` (TASK_KIND_IDENTITY): never merged. */
  threadIdentified: number;
  /** Event-identified, but the discriminator could not be read from the text (which form?): never merged. */
  undetermined: string[];
  /** Closed (done or cancelled) tasks about a linked event: never merged, never changed. */
  closedLeftAlone: number;
  /** An open group whose event key a closed task already holds: left alone. */
  blockedByClosed: string[];
  /** Undated open tasks whose kept deadline words now resolve against the linked event's date. */
  gainedDate: { taskId: string; expression: string; dueAt: string }[];
  undatedBefore: number;
  undatedAfter: number;
  /** Undated with deadline words that still do not resolve (and why). */
  stillUnresolved: { taskId: string; expression: string; reason: string }[];
}

export interface TasksServiceDeps {
  tasks: TasksRepository;
  events: EventsRepository;
  mail: TaskMail;
  extractor: TaskExtractor;
  timeZone: string;
  now?: () => Date;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

export interface ListOptions {
  open?: boolean;
  eventId?: string;
  dueBefore?: string;
}

const emptyKinds = (): Record<TaskKind, number> =>
  Object.fromEntries(TASK_KINDS.map((k) => [k, 0])) as Record<TaskKind, number>;

export class TasksService {
  constructor(private readonly deps: TasksServiceDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /**
   * Extracts tasks from every message the gate admits that has not been extracted yet, oldest first, and folds
   * them into the task list. A dry run (the default) calls the model and writes NOTHING: the report says what a
   * `--write` would do. With `write`, each message is committed as it is done (its tasks, then its mark), so a
   * run cut short keeps what it finished and a failed message is tried again next time.
   */
  async extract(options: {
    write: boolean;
    limit?: number;
    /** Only mail received at or after this instant (ISO). Older mail stays unextracted for a later run. */
    since?: string;
  }): Promise<ExtractReport> {
    const started = Date.now();
    const mail = await this.deps.mail.list();
    const admitted = mail.filter((m) => m.gate.extract);
    const unextracted = admitted.filter((m) => !m.extracted);
    const since = options.since;
    const pending =
      since === undefined ? unextracted : unextracted.filter((m) => m.receivedAt >= since);
    const todo = options.limit === undefined ? pending : pending.slice(0, options.limit);
    const report: ExtractReport = {
      dryRun: !options.write,
      considered: mail.length,
      notActionRequired: mail.filter(
        (m) => !m.gate.extract && m.gate.reason === 'not_action_required',
      ).length,
      broadcast: mail.filter((m) => !m.gate.extract && m.gate.reason === 'broadcast').length,
      alreadyExtracted: admitted.length - unextracted.length,
      notReached: pending.length - todo.length,
      olderThanSince: unextracted.length - pending.length,
      ...(since === undefined ? {} : { since }),
      examined: 0,
      failed: [],
      messagesWithNoTask: 0,
      asks: 0,
      byKind: emptyKinds(),
      tasks: { new: 0, askedAgain: 0, unchanged: 0, askedAgainAfterClosed: 0 },
      dated: 0,
      unresolved: [],
      droppedDue: [],
      linkedToEvent: todo.filter((m) => m.linkedEventId !== undefined).length,
      wouldMergeIfByEvent: 0,
      calls: 0,
      seconds: 0,
    };
    // The working list: stored tasks by key, plus (in a dry run) the ones this run would create or change.
    const working = new Map<string, { stored?: Task; next: TaskInput }>();
    const eventDates = new Map<string, string | undefined>();

    for (const m of todo) {
      const r = await this.deps.extractor.run(m.bodyRedacted ?? '');
      report.calls += r.calls.length;
      if (!r.ok) {
        report.failed.push({ gmailId: m.gmailId, reason: r.reason });
        this.deps.log?.('tasks: extraction failed', { gmailId: m.gmailId, reason: r.reason });
        continue;
      }
      report.examined++;
      if (r.tasks.length === 0) report.messagesWithNoTask++;
      for (const t of r.tasks) {
        if (t.droppedDueExpression !== undefined) report.droppedDue.push(t.droppedDueExpression);
      }
      const asks = await this.asksOf(m, r.tasks, eventDates);
      const changed: string[] = [];
      for (const ask of asks) {
        report.asks++;
        report.byKind[ask.kind]++;
        if (ask.due && 'unresolved' in ask.due) {
          report.unresolved.push({
            expression: ask.due.expression,
            reason: ask.due.unresolved,
          });
        }
        const slot = working.get(ask.key) ?? (await this.load(ask.key));
        const { change, next } = mergeAsk(slot?.next, ask);
        if (change === 'new') report.tasks.new++;
        else if (change === 'unchanged') report.tasks.unchanged++;
        else {
          report.tasks.askedAgain++;
          if (next.status === 'done' || next.status === 'cancelled')
            report.tasks.askedAgainAfterClosed++;
        }
        working.set(ask.key, { ...(slot?.stored ? { stored: slot.stored } : {}), next });
        if (change !== 'unchanged') changed.push(ask.key);
      }
      if (options.write) {
        for (const key of changed) await this.persist(key, working);
        await this.deps.mail.markExtracted(m.id, this.now().toISOString());
      }
    }
    const touched = [...working.values()].map((w) => w.next);
    report.dated = touched.filter((t) => t.dueAt !== undefined).length;
    report.wouldMergeIfByEvent = wouldMergeIfByEvent(touched);
    report.seconds = Math.round((Date.now() - started) / 100) / 10;
    return report;
  }

  /** A message's asks: one per kind (its first span of that kind), with the deadline resolved in code. */
  private async asksOf(
    m: MailForTasks,
    tasks: readonly ExtractedTask[],
    eventDates: Map<string, string | undefined>,
  ): Promise<Ask[]> {
    let eventDate: string | undefined;
    if (m.linkedEventId) {
      if (!eventDates.has(m.linkedEventId)) {
        const ev = await this.deps.events.findById(m.linkedEventId);
        eventDates.set(m.linkedEventId, ev?.date);
      }
      eventDate = eventDates.get(m.linkedEventId);
    }
    const byKind = new Map<TaskKind, ExtractedTask[]>();
    for (const t of tasks) byKind.set(t.kind, [...(byKind.get(t.kind) ?? []), t]);
    return [...byKind].map(([kind, same]): Ask => {
      const first = same[0] as ExtractedTask;
      const expression = same.find((t) => t.dueExpression !== undefined)?.dueExpression;
      const ask: Ask = {
        kind,
        gmailId: m.gmailId,
        receivedAt: m.receivedAt,
        title: first.title,
        key: taskKey(kind, {
          threadId: m.threadId,
          text: first.title,
          ...(m.linkedEventId ? { eventId: m.linkedEventId } : {}),
        }),
        ...(m.linkedEventId ? { eventId: m.linkedEventId } : {}),
      };
      if (expression !== undefined) {
        const r = resolveDue(expression, {
          messageDate: m.receivedAt,
          timeZone: this.deps.timeZone,
          ...(eventDate ? { eventDate } : {}),
        });
        ask.due = r.resolved
          ? { expression, dueAt: r.dueAt, from: r.from }
          : { expression, unresolved: r.reason };
      }
      return ask;
    });
  }

  private async load(key: string): Promise<{ stored?: Task; next: TaskInput } | undefined> {
    const stored = await this.deps.tasks.findByIdempotencyKey(key);
    if (!stored) return undefined;
    return { stored, next: toInput(stored) };
  }

  private async persist(
    key: string,
    working: Map<string, { stored?: Task; next: TaskInput }>,
  ): Promise<void> {
    const w = working.get(key);
    if (!w) return;
    if (!w.stored) {
      const stored = await this.deps.tasks.insert(w.next);
      working.set(key, { stored, next: toInput(stored) });
      return;
    }
    const patch = mailPatch(w.next, w.stored);
    const stored = await this.deps.tasks.updateById(w.stored._id, patch, w.stored.version);
    if (!stored)
      throw new Error(`task ${w.stored._id} changed while it was being updated; run extract again`);
    working.set(key, { stored, next: toInput(stored) });
  }

  /** Every task, any source, sorted by due date with undated ones last (then the most recently asked first). */
  async list(options: ListOptions = {}): Promise<Task[]> {
    const all: Task[] = [];
    let after: string | undefined;
    do {
      const page = await this.deps.tasks.findMany({ limit: 200, ...(after ? { after } : {}) });
      all.push(...page.items);
      after = page.nextCursor;
    } while (after);
    return all
      .filter((t) => !options.open || t.status === 'open' || t.status === 'doing')
      .filter((t) => options.eventId === undefined || t.relatedEventId === options.eventId)
      .filter(
        (t) =>
          options.dueBefore === undefined || (t.dueAt !== undefined && t.dueAt < options.dueBefore),
      )
      .sort(byDueThenRecent);
  }

  async show(id: EntityId): Promise<{ task: Task; asked: AskingMessage[] } | null> {
    const task = await this.deps.tasks.findById(id);
    if (!task) return null;
    const ids = task.sourceMessageIds ?? [];
    const found = await this.deps.mail.describe(ids);
    return {
      task,
      asked: ids.flatMap((g) => (found.has(g) ? [found.get(g) as AskingMessage] : [])),
    };
  }

  /**
   * M4d: brings STORED mail tasks in line with the event links (`inbox relink`). A dry run (the default) writes
   * nothing. No model is called.
   *
   *  - Dedup widens: open tasks of the same kind whose asking messages are linked to the same event become one
   *    task under the event key. The survivor is the task already holding that key, else the oldest; the others
   *    are cancelled with "merged into <id>", their asking messages moved onto the survivor. A closed task (done or
   *    cancelled) is never merged and never changed.
   *  - Dates resolve: an open, undated task whose kept deadline words are event-relative ("within 7 days of the
   *    event") gets the date counted from its linked event's date.
   *
   * Running it again after a --write changes nothing.
   */
  async applyEvents(options: { write: boolean }): Promise<ApplyEventsReport> {
    const all = (await this.list()).filter((t) => t.source === 'mail' && t.kind !== undefined);
    const mail = new Map((await this.deps.mail.list()).map((m) => [m.gmailId, m]));
    const isOpen = (t: Task): boolean => t.status === 'open' || t.status === 'doing';
    const report: ApplyEventsReport = {
      dryRun: !options.write,
      mailTasks: all.length,
      linkedToEvent: 0,
      sourcesDisagree: [],
      merges: [],
      absorbed: 0,
      rekeyed: 0,
      threadIdentified: 0,
      undetermined: [],
      closedLeftAlone: 0,
      blockedByClosed: [],
      gainedDate: [],
      undatedBefore: all.filter((t) => isOpen(t) && t.dueAt === undefined).length,
      undatedAfter: 0,
      stillUnresolved: [],
    };
    /** The events a task's asking messages are linked to: none, one, or (left alone) several. */
    const eventsOf = (t: Task): string[] => [
      ...new Set(
        (t.sourceMessageIds ?? []).flatMap((g) => {
          const e = mail.get(g)?.linkedEventId;
          return e ? [e] : [];
        }),
      ),
    ];
    // An event-identified kind groups by (kind, event); a thread-identified one is a group of itself: never merged,
    // never re-keyed, but still dated from its event.
    const groups = new Map<
      string,
      { key: string; eventId: string; open: Task[]; closedHolder?: Task }
    >();
    for (const t of all) {
      const linked = eventsOf(t);
      if (linked.length > 1) {
        report.sourcesDisagree.push(t._id);
        continue;
      }
      const e = linked[0];
      if (e === undefined) continue;
      report.linkedToEvent++;
      const kind = t.kind as TaskKind;
      const eventKey =
        TASK_KIND_IDENTITY[kind] === 'event'
          ? eventGroup(kind, { threadId: '', eventId: e, text: taskText(t) })
          : null;
      if (TASK_KIND_IDENTITY[kind] !== 'event') report.threadIdentified++;
      else if (eventKey === null) report.undetermined.push(t._id);
      const key = eventKey ?? t.idempotencyKey ?? '';
      const groupId = eventKey ?? `task:${t._id}`;
      const g = groups.get(groupId) ?? { key, eventId: e, open: [] };
      if (isOpen(t)) g.open.push(t);
      else {
        if (!(t.cancelledReason ?? '').startsWith(MERGED_PREFIX)) report.closedLeftAlone++;
        if (t.idempotencyKey === key) g.closedHolder = t;
      }
      groups.set(groupId, g);
    }

    const eventDates = new Map<string, string | undefined>();
    const dateOf = async (id: string): Promise<string | undefined> => {
      if (!eventDates.has(id)) eventDates.set(id, (await this.deps.events.findById(id))?.date);
      return eventDates.get(id);
    };
    const receivedAt = (g: string): string => mail.get(g)?.receivedAt ?? '';
    const results = new Map<string, Task>(all.map((t) => [t._id, t]));

    for (const g of groups.values()) {
      const key = g.key;
      if (g.open.length === 0) continue;
      if (g.closedHolder) {
        report.blockedByClosed.push(...g.open.map((t) => t._id));
        continue;
      }
      const byAge = [...g.open].sort(
        (a, b) => a.createdAt.localeCompare(b.createdAt) || a._id.localeCompare(b._id),
      );
      const survivor = g.open.find((t) => t.idempotencyKey === key) ?? byAge[0];
      if (survivor === undefined) continue;
      const absorbed = byAge.filter((t) => t._id !== survivor._id);
      const members = [survivor, ...absorbed];
      const newestFirst = [...members].sort((a, b) =>
        (b.lastAskedAt ?? '').localeCompare(a.lastAskedAt ?? ''),
      );
      const newest = newestFirst[0] ?? survivor;
      const ids = [...new Set(members.flatMap((t) => t.sourceMessageIds ?? []))].sort((a, b) =>
        receivedAt(b).localeCompare(receivedAt(a)),
      );
      const withDate = newestFirst.find((t) => t.dueAt !== undefined);
      const withWords = newestFirst.find((t) => t.dueExpression !== undefined);
      const next: TaskPatch = {
        idempotencyKey: key,
        relatedEventId: g.eventId,
        title: newest.title,
        sourceMessageIds: ids,
        askedCount: ids.length,
        ...(newest.lastAskedAt ? { lastAskedAt: newest.lastAskedAt } : {}),
      };
      if (withDate) {
        next.dueAt = withDate.dueAt;
        next.dueExpression = withDate.dueExpression;
        next.dueResolvedFrom = withDate.dueResolvedFrom;
      } else if (withWords?.dueExpression !== undefined) {
        next.dueExpression = withWords.dueExpression;
        const eventDate = await dateOf(g.eventId);
        const r = resolveDue(withWords.dueExpression, {
          messageDate: withWords.lastAskedAt ?? withWords.createdAt,
          timeZone: this.deps.timeZone,
          ...(eventDate ? { eventDate } : {}),
        });
        if (r.resolved && r.from === 'event') {
          next.dueAt = r.dueAt;
          next.dueResolvedFrom = 'event';
          report.gainedDate.push({
            taskId: survivor._id,
            expression: withWords.dueExpression,
            dueAt: r.dueAt,
          });
        } else {
          report.stillUnresolved.push({
            taskId: survivor._id,
            expression: withWords.dueExpression,
            reason: r.resolved ? 'resolves only from the message date' : r.reason,
          });
        }
      }
      if (absorbed.length > 0) {
        report.merges.push({
          eventId: g.eventId,
          kind: survivor.kind as string,
          survivorId: survivor._id,
          absorbedIds: absorbed.map((t) => t._id),
          titles: members.map((t) => t.title),
        });
        report.absorbed += absorbed.length;
      } else if (survivor.idempotencyKey !== key) report.rekeyed++;
      const changed = (Object.keys(next) as (keyof TaskPatch)[]).some(
        (k) => JSON.stringify(next[k]) !== JSON.stringify(survivor[k as keyof Task]),
      );
      results.set(survivor._id, { ...survivor, ...next } as Task);
      for (const t of absorbed)
        results.set(t._id, {
          ...t,
          status: 'cancelled',
          cancelledReason: `${MERGED_PREFIX}${survivor._id}`,
        });
      if (!options.write) continue;
      // The absorbed first: once they are cancelled the survivor's write is the only one left to do.
      for (const t of absorbed) {
        await this.deps.tasks.updateById(
          t._id,
          {
            status: 'cancelled',
            cancelledReason: `${MERGED_PREFIX}${survivor._id} (same kind, same event)`,
          },
          t.version,
        );
      }
      if (changed) {
        const stored = await this.deps.tasks.updateById(survivor._id, next, survivor.version);
        if (!stored)
          throw new Error(`task ${survivor._id} changed while it was being merged; run again`);
      }
    }
    report.undatedAfter = [...results.values()].filter(
      (t) => (t.status === 'open' || t.status === 'doing') && t.dueAt === undefined,
    ).length;
    return report;
  }

  async done(id: EntityId): Promise<Task | null> {
    return await this.setStatus(id, { status: 'done' });
  }

  /** "Dismiss" is a cancellation with the organiser's reason: there is no separate status (nothing is deleted). */
  async dismiss(id: EntityId, reason: string): Promise<Task | null> {
    return await this.setStatus(id, { status: 'cancelled', cancelledReason: reason });
  }

  private async setStatus(id: EntityId, patch: TaskPatch): Promise<Task | null> {
    const task = await this.deps.tasks.findById(id);
    if (!task) return null;
    return await this.deps.tasks.updateById(id, patch, task.version);
  }
}

function byDueThenRecent(a: Task, b: Task): number {
  if (a.dueAt !== undefined && b.dueAt !== undefined) return a.dueAt.localeCompare(b.dueAt);
  if (a.dueAt !== undefined) return -1;
  if (b.dueAt !== undefined) return 1;
  // Undated: the most recently asked (or created) first; ties by id, which grows with creation.
  return (
    (b.lastAskedAt ?? b.createdAt).localeCompare(a.lastAskedAt ?? a.createdAt) ||
    b._id.localeCompare(a._id)
  );
}

/** What a task's event discriminator is read from: its own words, never the model's label. */
function taskText(t: Task): string {
  return t.notes ? `${t.title}\n${t.notes}` : t.title;
}

/** A stored task as an input (the fields a write may carry). */
function toInput(t: Task): TaskInput {
  const { _id: _i, version: _v, createdAt: _c, updatedAt: _u, ...input } = t;
  return input;
}

/** The mail fields, as a patch. A merge never unsets a resolved due date (mergeAsk keeps it); this checks so. */
function mailPatch(next: TaskInput, stored: Task): TaskPatch {
  const patch: TaskPatch = {
    title: next.title,
    ...(next.sourceMessageIds ? { sourceMessageIds: next.sourceMessageIds } : {}),
    ...(next.askedCount !== undefined ? { askedCount: next.askedCount } : {}),
    ...(next.lastAskedAt ? { lastAskedAt: next.lastAskedAt } : {}),
    ...(next.dueAt ? { dueAt: next.dueAt } : {}),
    ...(next.dueExpression ? { dueExpression: next.dueExpression } : {}),
    ...(next.dueResolvedFrom ? { dueResolvedFrom: next.dueResolvedFrom } : {}),
    ...(next.relatedEventId ? { relatedEventId: next.relatedEventId } : {}),
  };
  if (stored.dueAt !== undefined && next.dueAt === undefined) {
    throw new Error(`task ${stored._id}: a merge never unsets a resolved due date`);
  }
  return patch;
}

/** How many tasks would fold into another if the key were (kind, linked event) rather than (kind, thread). */
export function wouldMergeIfByEvent(tasks: readonly TaskInput[]): number {
  const groups = new Map<string, number>();
  for (const t of tasks) {
    if (t.source !== 'mail' || t.relatedEventId === undefined || t.kind === undefined) continue;
    if (TASK_KIND_IDENTITY[t.kind] !== 'event') continue;
    const k = `${t.kind}:${t.relatedEventId}`;
    groups.set(k, (groups.get(k) ?? 0) + 1);
  }
  return [...groups.values()].reduce((n, size) => n + size - 1, 0);
}
