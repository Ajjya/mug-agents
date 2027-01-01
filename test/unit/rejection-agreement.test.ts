import { describe, expect, it } from 'vitest';
import { buildHarness } from '../support/planner-harness.js';
import { NOW, brief } from '../support/planner-fixtures.js';
import {
  FIXTURE_WRITES,
  InMemoryApprovalDecisionsRepository,
  InMemoryApprovalRequestsRepository,
  InMemoryEventsRepository,
  InMemoryTasksRepository,
} from '../support/in-memory.repositories.js';

/**
 * What "reject" means, stated as observable invariants:
 *   1. nothing from the rejected proposal is applied;
 *   2. the reason stays on record, and the rejected proposal is never edited or deleted;
 *   3. the decision is final for THAT request (it cannot be decided again);
 *   4. a rejection is not a dead end: planning again produces a NEW proposal, with a NEW approval request on the same
 *      thread, which is reviewed like any other.
 */
describe('a rejection is final for its request, and not a dead end', () => {
  it('reject, then plan again', async () => {
    const repos = {
      events: new InMemoryEventsRepository(FIXTURE_WRITES),
      tasks: new InMemoryTasksRepository(),
      requests: new InMemoryApprovalRequestsRepository(),
      decisions: new InMemoryApprovalDecisionsRepository(),
    };
    const h = buildHarness(repos);
    const first = await h.planner.startPlan(brief(), { now: NOW });
    if (first.status !== 'awaiting_approval') throw new Error('expected a review');
    await h.approvals.decide(
      first.requestId ?? '',
      { decision: 'reject', reason: 'redo' },
      'vlad',
      NOW,
    );

    // 1. nothing applied
    expect(await repos.tasks.count()).toBe(0);
    // 2. reason on record; the rejected request is still there, decided
    expect((await repos.events.findById(first.event._id))?.notes).toContain('redo');
    expect((await repos.requests.findById(first.requestId ?? ''))?.status).toBe('decided');
    // 3. final for that request
    await expect(
      h.approvals.decide(first.requestId ?? '', { decision: 'approve' }, 'vlad', NOW),
    ).rejects.toThrow(/already decided/);
    // 4. a new proposal, a new request, same thread
    const again = await h.planner.startPlan(brief(), { now: NOW });
    expect(again.status).toBe('awaiting_approval');
    if (again.status !== 'awaiting_approval') return;
    expect(again.requestId).not.toBe(first.requestId);
    expect(again.threadId).toBe(first.threadId);
  });
});
