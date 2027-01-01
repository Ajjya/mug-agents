import { SpeakersService } from '../../src/agents/speakers/speakers.service.js';
import { SpeakerPipelineStore } from '../../src/agents/speakers/speakers.store.js';
import type { EventsRepository } from '../../src/repositories/events.repository.js';
import type { MessagesRepository } from '../../src/repositories/messages.repository.js';
import type { SpeakersRepository } from '../../src/repositories/speakers.repository.js';
import {
  FIXTURE_WRITES,
  InMemoryEventsRepository,
  InMemoryMessagesRepository,
  InMemorySpeakersRepository,
} from './in-memory.repositories.js';

export interface SpeakerRepos {
  events: EventsRepository;
  speakers: SpeakersRepository;
  messages: MessagesRepository;
}

export const inMemorySpeakerRepos = (): SpeakerRepos => ({
  events: new InMemoryEventsRepository(FIXTURE_WRITES),
  speakers: new InMemorySpeakersRepository(FIXTURE_WRITES),
  messages: new InMemoryMessagesRepository(),
});

export interface SpeakersHarness {
  repos: SpeakerRepos;
  store: SpeakerPipelineStore;
  service: SpeakersService;
}

/** The real store and service over injected repositories. */
export function buildSpeakersHarness(repos: SpeakerRepos): SpeakersHarness {
  const store = new SpeakerPipelineStore(repos.events, repos.speakers, repos.messages);
  return { repos, store, service: new SpeakersService(store) };
}
