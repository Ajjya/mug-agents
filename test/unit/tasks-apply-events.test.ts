import { describe, expect, it } from 'vitest';
import type { InboundMessageInput } from '../../src/domain/inbox.schema.js';
import type { TaskInput, TaskKind } from '../../src/domain/task.schema.js';
import { taskKey } from '../../src/tasks/dedup.js';
import { endOfLocalDay } from '../../src/tasks/due.js';
import { TaskExtractor } from '../../src/tasks/extract.js';
import { formatApplyEvents } from '../../src/tasks/format.js';
import { TaskMail } from '../../src/tasks/task-mail.js';
import { TasksService } from '../../src/tasks/tasks.service.js';
import {
  FIXTURE_WRITES,
  InMemoryEventsRepository,
  InMemoryInboundMessagesRepository,
  InMemoryTasksRepository,
} from '../support/in-memory.repositories.js';
import { inboundInput } from '../support/inbox-fixtures.js';

// M4d section 7: stored tasks brought in line with the event links. No model: the extractor is never called.

const TZ = 'Europe/Lisbon';

async function setup() {
  const inbound = new InMemoryInboundMessagesRepository();
  const tasks = new InMemoryTasksRepository();
  const events = new InMemoryEventsRepository(FIXTURE_WRITES);
  const nov = await events.insert({
    title: 'November meetup',
    phase: 'done',
    date: '2026-11-04T18:00:00.000Z',
    coHostOrganisationIds: [],
    agenda: [],
  });
  const extractor = {
    run: () => {
      throw new Error('apply-events must never call the model');
    },
  } as unknown as TaskExtractor;
  const service = new TasksService({
    tasks,
    events,
    mail: new TaskMail(inbound, ['organiser@mug.invalid']),
    extractor,
    timeZone: TZ,
  });
  const mail = async (gmailId: string, threadId: string, day: string, eventId?: string) =>
    await inbound.insert(
      inboundInput({
        gmailId,
        threadId,
        receivedAt: `2026-11-${day}T10:00:00.000Z`,
        ...(eventId
          ? { linkedEventId: eventId, eventLinkedBy: 'alias' as const, linkState: 'auto' as const }
          : {}),
      } satisfies Partial<InboundMessageInput>),
    );
  const task = async (
    kind: TaskKind,
    gmailId: string,
    threadId: string,
    day: string,
    over: Partial<TaskInput> = {},
  ) =>
    await tasks.insert({
      title:
        kind === 'submit_form'
          ? `Please submit the closing form (${gmailId})`
          : `${kind} from ${gmailId}`,
      owner: 'organiser',
      status: 'open',
      source: 'mail',
      kind,
      idempotencyKey: taskKey(kind, { threadId }),
      sourceMessageIds: [gmailId],
      askedCount: 1,
      lastAskedAt: `2026-11-${day}T10:00:00.000Z`,
      ...over,
    });
  return { service, tasks, nov, mail, task };
}

describe('tasks apply-events: dedup widens to the event', () => {
  it('closing-form reminders in two threads about one event become one task; a second run changes nothing', async () => {
    const { service, tasks, nov, mail, task } = await setup();
    await mail('g1', 'thread-a', '05', nov._id);
    await mail('g2', 'thread-b', '06', nov._id);
    const a = await task('submit_form', 'g1', 'thread-a', '05', {
      dueExpression: 'as soon as possible',
    });
    const b = await task('submit_form', 'g2', 'thread-b', '06');

    const dry = await service.applyEvents({ write: false });
    expect(dry).toMatchObject({ dryRun: true, absorbed: 1, linkedToEvent: 2 });
    expect((await tasks.findById(b._id))?.status).toBe('open'); // nothing written

    const r = await service.applyEvents({ write: true });
    expect(r.merges).toEqual([
      expect.objectContaining({
        eventId: nov._id,
        kind: 'submit_form',
        survivorId: a._id,
        absorbedIds: [b._id],
      }),
    ]);
    const survivor = await tasks.findById(a._id);
    expect(survivor).toMatchObject({
      status: 'open',
      idempotencyKey: `mail:submit_form:event:${nov._id}:closing`,
      relatedEventId: nov._id,
      sourceMessageIds: ['g2', 'g1'], // newest first
      askedCount: 2,
      lastAskedAt: '2026-11-06T10:00:00.000Z',
      title: 'Please submit the closing form (g2)',
      dueExpression: 'as soon as possible',
    });
    expect(await tasks.findById(b._id)).toMatchObject({
      status: 'cancelled',
      cancelledReason: `merged into ${a._id} (same kind, same event)`,
    });

    const snapshot = (await tasks.findMany({ limit: 50 })).items;
    const again = await service.applyEvents({ write: true });
    expect(again).toMatchObject({ absorbed: 0, rekeyed: 0, merges: [], gainedDate: [] });
    expect((await tasks.findMany({ limit: 50 })).items).toEqual(snapshot);
    expect(formatApplyEvents(again).join('\n')).toContain('merge 0 task(s)');
  });

  it('a closed task is never merged and never changed', async () => {
    const { service, tasks, nov, mail, task } = await setup();
    await mail('g1', 'thread-a', '05', nov._id);
    await mail('g2', 'thread-b', '06', nov._id);
    const done = await task('submit_form', 'g1', 'thread-a', '05', { status: 'done' });
    const open = await task('submit_form', 'g2', 'thread-b', '06');
    const r = await service.applyEvents({ write: true });
    expect(r).toMatchObject({ absorbed: 0, rekeyed: 1, closedLeftAlone: 1 });
    expect(await tasks.findById(done._id)).toEqual(done);
    expect((await tasks.findById(open._id))?.status).toBe('open');
  });

  it('different kinds, or mail not linked to an event, are not merged', async () => {
    const { service, nov, mail, task } = await setup();
    await mail('g1', 'thread-a', '05', nov._id);
    await mail('g2', 'thread-b', '06', nov._id);
    await mail('g3', 'thread-c', '07');
    await task('submit_form', 'g1', 'thread-a', '05');
    await task('reimbursement', 'g2', 'thread-b', '06');
    await task('submit_form', 'g3', 'thread-c', '07');
    const r = await service.applyEvents({ write: true });
    expect(r).toMatchObject({ absorbed: 0, linkedToEvent: 2, rekeyed: 2 });
  });
});

describe('tasks apply-events: submit_form merges only the SAME form, read from the task text', () => {
  it('an activation-form task and a closing-form task for the same event stay separate', async () => {
    const { service, tasks, nov, mail, task } = await setup();
    await mail('g1', 'thread-a', '01', nov._id);
    await mail('g2', 'thread-b', '05', nov._id);
    await mail('g3', 'thread-c', '06', nov._id);
    const activation = await task('submit_form', 'g1', 'thread-a', '01', {
      title: 'Please make sure to fill out this event activation form prior to the event',
    });
    const closing1 = await task('submit_form', 'g2', 'thread-b', '05', {
      title: 'Please submit your event Closing Form via your unique link',
    });
    const closing2 = await task('submit_form', 'g3', 'thread-c', '06', {
      title: "Here's your reminder to submit the closing form as soon as possible",
    });
    const r = await service.applyEvents({ write: true });
    expect(r.merges).toEqual([
      expect.objectContaining({ survivorId: closing1._id, absorbedIds: [closing2._id] }),
    ]);
    expect(r).toMatchObject({ absorbed: 1, rekeyed: 1, undetermined: [] });
    expect(await tasks.findById(activation._id)).toMatchObject({
      status: 'open',
      idempotencyKey: `mail:submit_form:event:${nov._id}:activation`,
      sourceMessageIds: ['g1'],
    });
    expect(await tasks.findById(closing1._id)).toMatchObject({
      status: 'open',
      idempotencyKey: `mail:submit_form:event:${nov._id}:closing`,
    });
  });

  it('a form task whose text names neither form (or both) is never merged, and is listed', async () => {
    const { service, tasks, nov, mail, task } = await setup();
    await mail('g1', 'thread-a', '05', nov._id);
    await mail('g2', 'thread-b', '06', nov._id);
    const a = await task('submit_form', 'g1', 'thread-a', '05', {
      title: 'Please fill in the Event Support Form',
    });
    const b = await task('submit_form', 'g2', 'thread-b', '06', {
      title: 'Submit the activation form now and the closing form after',
    });
    const r = await service.applyEvents({ write: true });
    expect(r).toMatchObject({ absorbed: 0, rekeyed: 0 });
    expect([...r.undetermined].sort()).toEqual([a._id, b._id].sort());
    for (const t of [a, b]) {
      expect(await tasks.findById(t._id)).toMatchObject({
        status: 'open',
        idempotencyKey: t.idempotencyKey,
        sourceMessageIds: t.sourceMessageIds,
        relatedEventId: nov._id,
      });
    }
  });
});

describe('tasks apply-events: thread-identified kinds are never merged', () => {
  it('two different questions about one event, in two threads, stay two tasks (and keep their keys)', async () => {
    const { service, tasks, nov, mail, task } = await setup();
    await mail('g1', 'thread-a', '05', nov._id);
    await mail('g2', 'thread-b', '06', nov._id);
    const a = await task('provide_information', 'g1', 'thread-a', '05');
    const b = await task('provide_information', 'g2', 'thread-b', '06');
    const r = await service.applyEvents({ write: true });
    expect(r).toMatchObject({ absorbed: 0, rekeyed: 0, threadIdentified: 2, merges: [] });
    // Recorded as about the event (tasks list --event finds them), but each keeps its own thread key and asks.
    for (const t of [a, b]) {
      expect(await tasks.findById(t._id)).toMatchObject({
        status: 'open',
        idempotencyKey: t.idempotencyKey,
        sourceMessageIds: t.sourceMessageIds,
        relatedEventId: nov._id,
      });
    }
  });

  it('but a thread-identified task is still dated from its event', async () => {
    const { service, tasks, nov, mail, task } = await setup();
    await mail('g1', 'thread-a', '05', nov._id);
    const t = await task('logistics_response', 'g1', 'thread-a', '05', {
      dueExpression: 'before the event',
    });
    const r = await service.applyEvents({ write: true });
    expect(r.gainedDate).toHaveLength(1);
    expect((await tasks.findById(t._id))?.dueResolvedFrom).toBe('event');
  });
});

describe('tasks apply-events: dates resolve against the linked event', () => {
  it('"within 7 days of the event" gains the date counted from the event; a message-relative phrase does not', async () => {
    const { service, tasks, nov, mail, task } = await setup();
    await mail('g1', 'thread-a', '05', nov._id);
    await mail('g2', 'thread-b', '05', nov._id);
    const t = await task('submit_form', 'g1', 'thread-a', '05', {
      dueExpression: 'within 7 days of the event',
    });
    await task('reimbursement', 'g2', 'thread-b', '05', { dueExpression: 'as soon as possible' });
    const r = await service.applyEvents({ write: true });
    const dueAt = endOfLocalDay({ y: 2026, m: 11, d: 11 }, TZ);
    expect(r.gainedDate).toEqual([
      { taskId: t._id, expression: 'within 7 days of the event', dueAt },
    ]);
    expect(r).toMatchObject({ undatedBefore: 2, undatedAfter: 1 });
    expect(await tasks.findById(t._id)).toMatchObject({ dueAt, dueResolvedFrom: 'event' });
  });
});
