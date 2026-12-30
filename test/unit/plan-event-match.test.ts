import { expect, it } from 'vitest';
import { PlanPersistence } from '../../src/agents/planner/plan-persistence.js';
import type { EventBrief } from '../../src/agents/planner/planner.state.js';
import type { EventPhase } from '../../src/domain/event.schema.js';
import {
  FIXTURE_WRITES,
  InMemoryEventsRepository,
  InMemoryTasksRepository,
} from '../support/in-memory.repositories.js';

const DATE = '2027-05-05T18:00:00.000Z';
const brief = { theme: 'Indexes in practice', date: DATE, capacity: 40 } as EventBrief;

async function withEvent(phase: EventPhase) {
  const events = new InMemoryEventsRepository(FIXTURE_WRITES);
  // As `events -- add` or a note makes it: a title and no theme.
  const event = await events.insert({
    title: 'Indexes  in Practice',
    phase,
    date: DATE,
    coHostOrganisationIds: [],
    agenda: [],
  });
  return { event, plan: new PlanPersistence(events, new InMemoryTasksRepository()) };
}

it('a brief whose theme is the title of an event that day plans that event, not a second copy', async () => {
  const { event, plan } = await withEvent('idea');
  expect((await plan.findEvent(brief))?._id).toBe(event._id);
});

it('a cancelled event with that title is not planned again', async () => {
  const { plan } = await withEvent('cancelled');
  expect(await plan.findEvent(brief)).toBeNull();
});
