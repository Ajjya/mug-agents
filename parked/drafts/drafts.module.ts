import { Logger, Module } from '@nestjs/common';
import { APP_CONFIG } from '../../src/config/config.module.js';
import { ConfigError, type AppConfig } from '../../src/config/env.schema.js';
import { requireImapCredentials } from '../../src/inbox/inbox.config.js';
import {
  CONTACTS_REPOSITORY,
  INBOUND_MESSAGES_REPOSITORY,
  MongoContactsRepository,
  MongoInboundMessagesRepository,
  type ContactsRepository,
  type InboundMessagesRepository,
} from '../../src/inbox/repositories.js';
import { MongoModule } from '../../src/mongo/mongo.module.js';
import {
  MESSAGES_REPOSITORY,
  type MessagesRepository,
} from '../../src/repositories/messages.repository.js';
import { RepositoriesModule } from '../../src/repositories/repositories.module.js';
import { TASKS_REPOSITORY, type TasksRepository } from '../../src/repositories/tasks.repository.js';
import {
  SPEAKERS_REPOSITORY,
  type SpeakersRepository,
} from '../../src/repositories/speakers.repository.js';
import { ImapDraftsReader, ImapDraftsWriter } from './drafts-imap.js';
import { DraftsService } from './drafts.service.js';

/** The organiser's own address, the From of every draft. Demanded at boot: no draft can exist without it. */
function fromAddress(c: AppConfig): { name?: string; address: string } {
  if (c.IMAP_USER === undefined) {
    throw new ConfigError(['IMAP_USER: required for Gmail drafts (it is the From address)']);
  }
  return { address: c.IMAP_USER, ...(c.DRAFTS_FROM_NAME ? { name: c.DRAFTS_FROM_NAME } : {}) };
}

/**
 * Gmail drafts (M4b). Imported only by the drafts CLI and by tests. It does NOT boot the inbox module (no
 * label configuration is needed to write a draft); it reads inbound messages through the same repository.
 * The app password is demanded lazily, on the first Gmail call, so `pending` and `show` need none.
 */
@Module({
  imports: [MongoModule, RepositoriesModule],
  providers: [
    { provide: INBOUND_MESSAGES_REPOSITORY, useClass: MongoInboundMessagesRepository },
    { provide: CONTACTS_REPOSITORY, useClass: MongoContactsRepository },
    {
      provide: DraftsService,
      inject: [
        APP_CONFIG,
        MESSAGES_REPOSITORY,
        SPEAKERS_REPOSITORY,
        INBOUND_MESSAGES_REPOSITORY,
        CONTACTS_REPOSITORY,
        TASKS_REPOSITORY,
      ],
      useFactory: (
        c: AppConfig,
        messages: MessagesRepository,
        speakers: SpeakersRepository,
        inbound: InboundMessagesRepository,
        contacts: ContactsRepository,
        tasks: TasksRepository,
      ) => {
        const logger = new Logger('Drafts');
        return new DraftsService({
          messages,
          speakers,
          inbound,
          contacts,
          tasks,
          writer: () => ImapDraftsWriter.fromCredentials(requireImapCredentials(c)),
          reader: () => ImapDraftsReader.fromCredentials(requireImapCredentials(c)),
          from: fromAddress(c),
          timeZone: c.EVENT_TIME_ZONE,
          log: (message, fields) => {
            logger.log(message, fields ?? {});
          },
        });
      },
    },
  ],
  exports: [DraftsService],
})
export class DraftsModule {}
