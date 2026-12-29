import { describe, expect, it } from 'vitest';
import type { InboundMessage, InboundMessageInput } from '../../src/domain/inbox.schema.js';
import type { TaskInput } from '../../src/domain/task.schema.js';
import { callStructured, type StructuredCall } from '../../src/llm/structured.js';
import { taskKey } from '../../src/tasks/dedup.js';
import { endOfLocalDay } from '../../src/tasks/due.js';
import { TaskExtractor } from '../../src/tasks/extract.js';
import { formatExtractReport, formatTaskRow } from '../../src/tasks/format.js';
import { TaskMail } from '../../src/tasks/task-mail.js';
import {
  type Ask,
  TasksService,
  mergeAsk,
  wouldMergeIfByEvent,
} from '../../src/tasks/tasks.service.js';
import {
  FIXTURE_WRITES,
  InMemoryEventsRepository,
  InMemoryInboundMessagesRepository,
  InMemoryTasksRepository,
} from '../support/in-memory.repositories.js';
import { inboundInput } from '../support/inbox-fixtures.js';
import { StubProvider, silentLogger, type Scripted } from '../support/stub-provider.js';
import { taskInput } from '../support/fixtures.js';

// Fictional shapes, after real messages (no real mail is ever committed).

const ME = 'organiser@mug.invalid';
const TZ = 'Europe/Lisbon';
const triage = (over: Partial<NonNullable<InboundMessage['triage']>> = {}) =>
  ({
    intent: 'community_manager',
    sentiment_decision: 'asks_question',
    mentions: { dates: [], people: [], organisations: [] },
    materials: { abstract: false, bio: false, photo: false, slides: false },
    asks: [],
    needs_human: false,
    reason: '',
    confidence: 'high',
    attachmentChecks: [],
    model: 'ollama:stub',
    decidedBy: 'model',
    ...over,
  }) as NonNullable<InboundMessage['triage']>;

const CLOSING = 'Please submit the Closing Form for your meetup.';
const answer = (tasks: { kind: string; span: string; due_expression?: string | null }[]) =>
  JSON.stringify({ tasks: tasks.map((t) => ({ due_expression: null, ...t })) });

function message(n: number, over: Partial<InboundMessageInput> = {}): InboundMessageInput {
  const day = String(n).padStart(2, '0');
  return inboundInput({
    gmailId: `g-${day}`,
    threadId: 'closing-thread',
    receivedAt: `2026-11-${day}T10:00:00.000Z`,
    bodyText: CLOSING,
    bodyRedacted: CLOSING,
    bodySnippet: CLOSING,
    triageState: 'done',
    triage: triage(),
    ...over,
  });
}

async function setup(script: Scripted[], messages: InboundMessageInput[]) {
  const inbound = new InMemoryInboundMessagesRepository();
  for (const m of messages) await inbound.insert(m);
  const tasks = new InMemoryTasksRepository();
  const provider = new StubProvider(script);
  const call: StructuredCall = (schema, prompt, opts) =>
    callStructured(schema, prompt, opts, {
      ladder: [{ provider: 'ollama', model: 'stub' }],
      provider: () => provider,
      maxAttempts: 2,
      timeoutMs: 1000,
      logger: silentLogger,
    });
  const service = new TasksService({
    tasks,
    events: new InMemoryEventsRepository(FIXTURE_WRITES),
    mail: new TaskMail(inbound, [ME]),
    extractor: new TaskExtractor({ call, startAt: 0 }),
    timeZone: TZ,
  });
  return { service, tasks, inbound, provider };
}

const allTasks = async (repo: InMemoryTasksRepository) =>
  (await repo.findMany({ limit: 200 })).items;

describe('dedup: the same kind of ask in the same thread is one task', () => {
  it('ten messages asking for the closing form are ONE task, asked 10 times; running again changes nothing', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => message(i + 1));
    const { service, tasks, provider } = await setup(
      ten.map(() => answer([{ kind: 'submit_form', span: CLOSING }])),
      ten,
    );
    const r = await service.extract({ write: true });
    expect(r).toMatchObject({ examined: 10, asks: 10, tasks: { new: 1, askedAgain: 9 } });
    const [t, ...rest] = await allTasks(tasks);
    expect(rest).toEqual([]);
    expect(t).toMatchObject({
      source: 'mail',
      kind: 'submit_form',
      title: CLOSING,
      askedCount: 10,
      lastAskedAt: '2026-11-10T10:00:00.000Z',
      idempotencyKey: taskKey('submit_form', { threadId: 'closing-thread' }),
      status: 'open',
      owner: 'organiser',
    });
    expect(t?.sourceMessageIds?.[0]).toBe('g-10'); // newest first
    expect(t?.sourceMessageIds).toHaveLength(10);

    // Every message is marked: a second run calls no model and touches nothing.
    const calls = provider.requests.length;
    const again = await service.extract({ write: true });
    expect(provider.requests.length).toBe(calls);
    expect(again).toMatchObject({
      alreadyExtracted: 10,
      examined: 0,
      tasks: { new: 0, askedAgain: 0 },
    });
    expect(await allTasks(tasks)).toEqual([t]);
  });

  it('a dry run calls the model, reports what it would do, and writes nothing (not even the mark)', async () => {
    const two = [message(1), message(2)];
    const { service, tasks, inbound } = await setup(
      two.map(() => answer([{ kind: 'submit_form', span: CLOSING }])),
      two,
    );
    const r = await service.extract({ write: false });
    expect(r).toMatchObject({ dryRun: true, tasks: { new: 1, askedAgain: 1 } });
    expect(await allTasks(tasks)).toEqual([]);
    expect((await inbound.findByGmailId('g-01'))?.tasksExtractedAt).toBeUndefined();
    expect(formatExtractReport(r)).toMatch(/^DRY RUN: nothing written/);
  });

  it('several asks of one kind in one message count once; different kinds are different tasks', async () => {
    const body = 'Make the event public. Use the new branding. Then send me the attendee count.';
    const { service, tasks } = await setup(
      [
        answer([
          { kind: 'publish_or_edit_event_page', span: 'Make the event public.' },
          { kind: 'publish_or_edit_event_page', span: 'Use the new branding.' },
          { kind: 'provide_information', span: 'send me the attendee count' },
        ]),
      ],
      [message(1, { bodyText: body, bodyRedacted: body })],
    );
    const r = await service.extract({ write: true });
    expect(r.asks).toBe(2);
    const stored = await allTasks(tasks);
    expect(stored.map((t) => [t.kind, t.askedCount, t.title])).toEqual([
      ['publish_or_edit_event_page', 1, 'Make the event public.'],
      ['provide_information', 1, 'send me the attendee count'],
    ]);
  });

  it('the same kind in ANOTHER thread is another task (no event is guessed from a subject)', async () => {
    const two = [message(1), message(2, { threadId: 'another-thread' })];
    const { service, tasks } = await setup(
      two.map(() => answer([{ kind: 'submit_form', span: CLOSING }])),
      two,
    );
    await service.extract({ write: true });
    expect((await allTasks(tasks)).map((t) => t.askedCount)).toEqual([1, 1]);
  });
});

describe('mergeAsk (pure)', () => {
  const ask = (over: Partial<Ask> = {}): Ask => ({
    kind: 'submit_form',
    gmailId: 'g-2',
    receivedAt: '2026-11-02T10:00:00.000Z',
    title: 'newer',
    key: 'k',
    ...over,
  });
  const base = mergeAsk(
    undefined,
    ask({ gmailId: 'g-1', receivedAt: '2026-11-01T10:00:00.000Z', title: 'older' }),
  ).next;

  it('the same message twice changes nothing', () => {
    expect(mergeAsk(base, ask({ gmailId: 'g-1' }))).toEqual({ change: 'unchanged', next: base });
  });

  it('an OLDER ask is appended and changes neither title nor lastAskedAt', () => {
    const newer = mergeAsk(undefined, ask()).next;
    const r = mergeAsk(
      newer,
      ask({ gmailId: 'g-0', receivedAt: '2026-10-01T10:00:00.000Z', title: 'oldest' }),
    );
    expect(r.next).toMatchObject({
      title: 'newer',
      sourceMessageIds: ['g-2', 'g-0'],
      askedCount: 2,
    });
    expect(r.next.lastAskedAt).toBe('2026-11-02T10:00:00.000Z');
  });

  it('a reminder with no deadline, or with words that cannot be resolved, keeps the date already known', () => {
    const dated = mergeAsk(undefined, {
      ...ask({ gmailId: 'g-1', receivedAt: '2026-11-01T10:00:00.000Z' }),
      due: { expression: 'by Friday', dueAt: '2026-11-06T23:59:59.999Z', from: 'message' },
    }).next;
    const plain = mergeAsk(dated, ask()).next;
    expect(plain).toMatchObject({ dueAt: '2026-11-06T23:59:59.999Z', dueExpression: 'by Friday' });
    const vague = mergeAsk(dated, {
      ...ask(),
      due: { expression: 'soon', unresolved: 'not understood' },
    }).next;
    expect(vague).toMatchObject({ dueAt: '2026-11-06T23:59:59.999Z', dueExpression: 'by Friday' });
  });

  it('being asked again never reopens a task the organiser closed', () => {
    const done: TaskInput = { ...base, status: 'done' };
    expect(mergeAsk(done, ask()).next.status).toBe('done');
  });

  it('wouldMergeIfByEvent counts tasks of one kind about one linked event', () => {
    const t = (kind: TaskInput['kind'], relatedEventId?: string): TaskInput => ({
      ...base,
      kind,
      ...(relatedEventId ? { relatedEventId } : {}),
    });
    expect(
      wouldMergeIfByEvent([
        t('submit_form', 'e1'),
        t('submit_form', 'e1'),
        t('submit_form', 'e2'),
        t('other', 'e1'),
        t('submit_form'),
      ]),
    ).toBe(1);
  });
});

describe('dates: resolved in code, reported when they cannot be', () => {
  it('"by Friday" is resolved against the message date; "before the event" with no linked event is reported', async () => {
    const body =
      'Please submit the Closing Form by Friday. Also share the photos before the event.';
    const { service, tasks } = await setup(
      [
        answer([
          {
            kind: 'submit_form',
            span: 'Please submit the Closing Form',
            due_expression: 'by Friday',
          },
          {
            kind: 'provide_information',
            span: 'share the photos',
            due_expression: 'before the event',
          },
        ]),
      ],
      // Wednesday 4 November 2026
      [message(4, { bodyText: body, bodyRedacted: body })],
    );
    const r = await service.extract({ write: true });
    expect(r.dated).toBe(1);
    expect(r.unresolved).toEqual([{ expression: 'before the event', reason: 'no linked event' }]);
    const [form, photos] = await allTasks(tasks);
    expect(form).toMatchObject({
      dueAt: endOfLocalDay({ y: 2026, m: 11, d: 6 }, TZ),
      dueExpression: 'by Friday',
      dueResolvedFrom: 'message',
    });
    expect(photos?.dueAt).toBeUndefined();
    expect(photos?.dueExpression).toBe('before the event');
    if (!form) throw new Error('no task');
    expect(formatTaskRow(form, TZ)).toContain('6 Nov 2026');
  });

  it('a deadline from another sentence than the ask is dropped and reported', async () => {
    const body =
      'Please submit the Closing Form.\n\nThe venue is booked.\n\nThe photos are due by Friday.';
    const { service, tasks } = await setup(
      [
        answer([
          {
            kind: 'submit_form',
            span: 'Please submit the Closing Form',
            due_expression: 'by Friday',
          },
        ]),
      ],
      [message(4, { bodyText: body, bodyRedacted: body })],
    );
    const r = await service.extract({ write: true });
    expect(r.droppedDue).toEqual(['by Friday']);
    expect((await allTasks(tasks))[0]?.dueAt).toBeUndefined();
  });
});

describe('what is never examined, and what is tried again', () => {
  it('a broadcast and a message that is not action_required never reach the model', async () => {
    const { service, provider } = await setup(
      [],
      [
        message(1, { to: [{ address: 'leaders@list.invalid' }] }),
        message(2, { triage: triage({ sentiment_decision: 'unclear' }) }),
      ],
    );
    const r = await service.extract({ write: true });
    expect(r).toMatchObject({ broadcast: 1, notActionRequired: 1, examined: 0 });
    expect(provider.requests).toEqual([]);
  });

  it('a failed extraction leaves the message unmarked, to be tried again; --limit leaves the rest', async () => {
    const { service, inbound } = await setup(
      ['not json', 'still not json', answer([{ kind: 'submit_form', span: CLOSING }])],
      [message(1), message(2)],
    );
    const r = await service.extract({ write: true, limit: 1 });
    expect(r.failed).toEqual([{ gmailId: 'g-01', reason: 'validation' }]);
    expect(r.notReached).toBe(1);
    expect((await inbound.findByGmailId('g-01'))?.tasksExtractedAt).toBeUndefined();
  });
});

describe('--since: recent mail first, the rest left for later', () => {
  it('mail received before --since is not examined and not marked, and a later run without it reaches it', async () => {
    const { service, inbound, provider } = await setup(
      [
        answer([{ kind: 'submit_form', span: CLOSING }]),
        answer([{ kind: 'submit_form', span: CLOSING }]),
      ],
      [message(1), message(20)],
    );
    const r = await service.extract({ write: true, since: '2026-11-15T00:00:00.000Z' });
    expect(r).toMatchObject({
      examined: 1,
      olderThanSince: 1,
      alreadyExtracted: 0,
      tasks: { new: 1 },
    });
    expect(provider.requests).toHaveLength(1);
    expect((await inbound.findByGmailId('g-01'))?.tasksExtractedAt).toBeUndefined();
    expect(formatExtractReport(r)).toContain('received before 2026-11-15, left unextracted 1');
    const later = await service.extract({ write: true });
    expect(later).toMatchObject({ examined: 1, alreadyExtracted: 1, tasks: { askedAgain: 1 } });
  });
});

describe('list, done, dismiss', () => {
  it('one list of every task: dated first by date, then undated; --open hides closed ones', async () => {
    const { service, tasks } = await setup([], []);
    await tasks.insert(taskInput({ title: 'planner, undated' }));
    await tasks.insert(taskInput({ title: 'late', dueAt: '2026-12-10T10:00:00.000Z' }));
    await tasks.insert(taskInput({ title: 'soon', dueAt: '2026-11-10T10:00:00.000Z' }));
    await tasks.insert(taskInput({ title: 'closed', status: 'done' }));
    expect((await service.list()).map((t) => t.title)).toEqual([
      'soon',
      'late',
      'closed',
      'planner, undated',
    ]);
    expect((await service.list({ open: true })).map((t) => t.title)).toEqual([
      'soon',
      'late',
      'planner, undated',
    ]);
    expect(
      (await service.list({ dueBefore: '2026-12-01T00:00:00.000Z' })).map((t) => t.title),
    ).toEqual(['soon']);
  });

  it('done and dismiss set the status; a dismissal carries its reason', async () => {
    const { service, tasks } = await setup([], []);
    const a = await tasks.insert(taskInput({ title: 'a' }));
    const b = await tasks.insert(taskInput({ title: 'b' }));
    expect((await service.done(a._id))?.status).toBe('done');
    expect(await service.dismiss(b._id, 'for another organiser')).toMatchObject({
      status: 'cancelled',
      cancelledReason: 'for another organiser',
    });
    expect(await service.done('0123456789abcdef01234567')).toBeNull();
  });

  it('a task asked again after it was done stays done, and the report says so', async () => {
    const { service, tasks, inbound } = await setup(
      [
        answer([{ kind: 'submit_form', span: CLOSING }]),
        answer([{ kind: 'submit_form', span: CLOSING }]),
      ],
      [message(1)],
    );
    await service.extract({ write: true });
    const [t] = await allTasks(tasks);
    if (!t) throw new Error('no task');
    await service.done(t._id);
    await inbound.insert(message(2)); // a reminder, later, in the same thread
    const r = await service.extract({ write: true });
    expect(r.tasks).toMatchObject({ askedAgain: 1, askedAgainAfterClosed: 1 });
    expect(await allTasks(tasks)).toEqual([
      expect.objectContaining({ status: 'done', askedCount: 2 }),
    ]);
  });
});
