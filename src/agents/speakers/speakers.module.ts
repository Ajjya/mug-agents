import { Module } from '@nestjs/common';
import { EVENTS_REPOSITORY, type EventsRepository } from '../../repositories/events.repository.js';
import {
  MESSAGES_REPOSITORY,
  type MessagesRepository,
} from '../../repositories/messages.repository.js';
import { RepositoriesModule } from '../../repositories/repositories.module.js';
import {
  SPEAKERS_REPOSITORY,
  type SpeakersRepository,
} from '../../repositories/speakers.repository.js';
import { SpeakersService } from './speakers.service.js';
import { SpeakerPipelineStore } from './speakers.store.js';

@Module({
  imports: [RepositoriesModule],
  providers: [
    {
      provide: SpeakersService,
      inject: [EVENTS_REPOSITORY, SPEAKERS_REPOSITORY, MESSAGES_REPOSITORY],
      useFactory: (
        events: EventsRepository,
        speakers: SpeakersRepository,
        messages: MessagesRepository,
      ) => new SpeakersService(new SpeakerPipelineStore(events, speakers, messages)),
    },
  ],
  exports: [SpeakersService],
})
export class SpeakersModule {}
