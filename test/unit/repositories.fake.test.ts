import {
  FIXTURE_WRITES,
  InMemoryApprovalDecisionsRepository,
  InMemoryApprovalRequestsRepository,
  InMemoryEventsRepository,
  InMemoryOrganisationsRepository,
  InMemorySpeakersRepository,
  InMemoryTasksRepository,
  InMemoryMessagesRepository,
} from '../support/in-memory.repositories.js';
import {
  approvalDecisionsContract,
  approvalRequestsContract,
  eventsContract,
  organisationsContract,
  speakersContract,
  tasksContract,
  messagesContract,
} from '../support/repository-contract.js';

// The same contract suite runs against the Mongo repositories in test/integration.
eventsContract(() => new InMemoryEventsRepository(FIXTURE_WRITES));
speakersContract(() => new InMemorySpeakersRepository(FIXTURE_WRITES));
organisationsContract(() => new InMemoryOrganisationsRepository(FIXTURE_WRITES));
tasksContract(() => new InMemoryTasksRepository());
approvalRequestsContract(() => new InMemoryApprovalRequestsRepository());
approvalDecisionsContract(() => new InMemoryApprovalDecisionsRepository());
messagesContract(() => new InMemoryMessagesRepository());
