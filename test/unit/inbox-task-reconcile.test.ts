import { describe, expect, it } from 'vitest';
import type { InboundMessage } from '../../src/domain/inbox.schema.js';
import type { Task } from '../../src/domain/task.schema.js';
import { inboxTaskTitle, reconcileInboxTasks } from '../../src/inbox/inbox-tasks.js';
import { type InboxHarness, NEUTRAL_ANSWER, buildInboxHarness } from '../support/inbox-harness.js';

const NOW = new Date('2026-11-01T12:00:00.000Z');
const answer = (over: Record<string, unknown>) =>
  JSON.stringify({ ...JSON.parse(NEUTRAL_ANSWER), ...over });
const ACCEPT = 'Yes, I would love to speak';

/** Scripts the model by what it is asked about; everything else gets the neutral answer. */
function answerWhen(h: InboxHarness, rules: () => [contains: string, reply: string][]): void {
  const original = h.model.chat.bind(h.model);
  h.model.chat = (req) => {
    const rule = rules().find(([text]) => req.prompt.includes(text));
    if (rule) h.model.queue = [() => rule[1]];
    return original(req);
  };
}

const t = (
  title: string,
  status: Task['status'],
  id = title,
): Pick<Task, '_id' | 'title' | 'status'> => ({
  _id: id,
  title,
  status,
});

describe('needs_human raises nothing (unmeasured)', () => {
  const from = { address: 'a@b.invalid', name: 'Ana' };
  const summary = (over: Record<string, unknown>) =>
    ({ ...JSON.parse(NEUTRAL_ANSWER), intent: 'venue_reply', ...over }) as NonNullable<
      InboundMessage['triage']
    >;
  it('no task for needs_human alone, whatever the reason', () => {
    expect(
      inboxTaskTitle(
        { from },
        summary({ needs_human: true, reason: 'garbled', sentiment_decision: 'asks_question' }),
      ),
    ).toBeNull();
  });
  it('a decision the triage reads still raises its own task, needs_human or not', () => {
    expect(
      inboxTaskTitle(
        { from },
        summary({ needs_human: true, reason: 'garbled', sentiment_decision: 'accepts' }),
      ),
    ).toBe('Ana appears to accept: confirm their status yourself');
  });
});

describe('reconcileInboxTasks (pure)', () => {
  it('keeps a live task the triage still calls for, and raises nothing', () => {
    expect(reconcileInboxTasks([t('A', 'open')], 'A', 'x/accepts')).toEqual({
      cancel: [],
      raise: null,
      kept: 1,
    });
  });

  it('cancels a live task the triage no longer calls for, with the reason saying so', () => {
    const r = reconcileInboxTasks([t('A', 'doing')], null, 'other/unclear');
    expect(r.raise).toBeNull();
    expect(r.cancel).toEqual([
      {
        id: 'A',
        reason: 'triage changed (now other/unclear): the message no longer calls for a task',
      },
    ]);
  });

  it('replaces a task the triage now words differently: cancel the old, raise the new', () => {
    const r = reconcileInboxTasks([t('A', 'open')], 'B', 'x/sends_material');
    expect(r.cancel.map((c) => c.reason)).toEqual([
      'triage changed (now x/sends_material): the message now calls for a different task',
    ]);
    expect(r.raise).toBe('B');
  });

  it('never raises again what a human has done, and never touches done or cancelled tasks', () => {
    expect(reconcileInboxTasks([t('A', 'done')], 'A', 'x')).toEqual({
      cancel: [],
      raise: null,
      kept: 0,
    });
    expect(reconcileInboxTasks([t('A', 'cancelled')], null, 'x').cancel).toEqual([]);
    // Cancelled earlier, called for again: raised again.
    expect(reconcileInboxTasks([t('A', 'cancelled')], 'A', 'x').raise).toBe('A');
  });

  it('an open task an earlier version raised from needs_human is cancelled as unmeasured', () => {
    const human = 'Read the message from Ana: triage asked for a human';
    const r = reconcileInboxTasks(
      [t(human, 'open')],
      null,
      'venue_reply/asks_question, needs_human',
    );
    expect(r.cancel).toEqual([
      {
        id: human,
        reason:
          'the needs_human flag was unmeasured and is being redefined: it no longer raises a task',
      },
    ]);
    expect(r.raise).toBeNull();
  });

  it('a duplicate live task is cancelled as a duplicate', () => {
    const r = reconcileInboxTasks([t('A', 'open', '1'), t('A', 'open', '2')], 'A', 'x');
    expect(r.kept).toBe(1);
    expect(r.cancel).toEqual([
      { id: '2', reason: 'a duplicate of another open task for the same message' },
    ]);
  });

  it('titles: platform mail raises nothing; a failed triage asks a human to read it', () => {
    const from = { address: 'a@b.invalid', name: 'Ana' };
    expect(inboxTaskTitle({ from }, undefined)).toBe(
      'Read the reply from Ana: triage could not classify it',
    );
    expect(
      inboxTaskTitle(
        { from },
        {
          ...(JSON.parse(NEUTRAL_ANSWER) as NonNullable<InboundMessage['triage']>),
          intent: 'platform_notification',
          needs_human: true,
        },
      ),
    ).toBeNull();
  });
});

describe('re-triage reconciles the tasks an earlier triage raised', () => {
  async function accepted(): Promise<{ h: InboxHarness; setAccept: (a: string) => void }> {
    const h = buildInboxHarness();
    let acceptAnswer = answer({ sentiment_decision: 'accepts' });
    answerWhen(h, () => [[ACCEPT, acceptAnswer]]);
    await h.service.poll({ now: NOW });
    return { h, setAccept: (a) => (acceptAnswer = a) };
  }
  const live = async (h: InboxHarness) =>
    (await h.repos.tasks.findMany({ limit: 200 })).items.filter(
      (x) => x.status === 'open' || x.status === 'doing',
    );

  it('a task whose reason has gone is cancelled with the reason, and a second re-triage changes nothing', async () => {
    const { h, setAccept } = await accepted();
    const before = await live(h);
    const raised = before.find((x) => x.title.includes('appears to accept'));
    expect(raised).toBeDefined();

    setAccept(answer({ sentiment_decision: 'unclear' }));
    const r = await h.service.retriage();
    expect(r.tasks.cancelled).toBeGreaterThanOrEqual(1);
    const after = await h.repos.tasks.findById(raised?._id ?? '');
    expect(after).toMatchObject({
      status: 'cancelled',
      cancelledReason: 'triage changed (now other/unclear): the message no longer calls for a task',
    });

    const count = await h.repos.tasks.count();
    const again = await h.service.retriage();
    expect(again.tasks).toEqual({ raised: 0, cancelled: 0, kept: (await live(h)).length });
    expect(await h.repos.tasks.count()).toBe(count);
  });

  it('a task the new triage still calls for is kept, not duplicated', async () => {
    const { h } = await accepted();
    const before = (await live(h)).map((x) => x._id).sort();
    const r = await h.service.retriage();
    expect(r.tasks.raised).toBe(0);
    expect(r.tasks.cancelled).toBe(0);
    expect((await live(h)).map((x) => x._id).sort()).toEqual(before);
  });

  it('a task a human has done is not raised again by a re-triage', async () => {
    const { h } = await accepted();
    const task = (await live(h)).find((x) => x.title.includes('appears to accept'));
    await h.repos.tasks.updateById(task?._id ?? '', { status: 'done' }, task?.version ?? 0);
    const r = await h.service.retriage();
    expect(r.tasks.raised).toBe(0);
    expect((await live(h)).some((x) => x.title.includes('appears to accept'))).toBe(false);
  });

  it('reconcile-tasks (no model): a dry run writes nothing; --write cancels what the stored triage no longer calls for', async () => {
    const { h } = await accepted();
    const task = (await live(h)).find((x) => x.title.includes('appears to accept'));
    // The stored triage changes under the task, as a re-triage before this fix left it.
    const m = (await h.repos.inbound.findRecent(50)).find(
      (x) => x.triage?.sentiment_decision === 'accepts',
    );
    expect(m).toBeDefined();
    await h.repos.inbound.update(m?._id ?? '', {
      triage: {
        ...(m?.triage as NonNullable<typeof m>['triage'] & object),
        sentiment_decision: 'unclear',
      },
    });
    const calls = h.model.calls;

    const dry = await h.service.reconcileAllTasks();
    expect(dry).toMatchObject({ written: false, tasks: { cancelled: 1, raised: 0 } });
    expect((await h.repos.tasks.findById(task?._id ?? ''))?.status).toBe('open');

    const wet = await h.service.reconcileAllTasks({ write: true });
    expect(wet.tasks.cancelled).toBe(1);
    expect((await h.repos.tasks.findById(task?._id ?? ''))?.status).toBe('cancelled');
    expect(h.model.calls).toBe(calls); // no model call
    expect((await h.service.reconcileAllTasks({ write: true })).tasks).toMatchObject({
      cancelled: 0,
      raised: 0,
    });
  });
});
