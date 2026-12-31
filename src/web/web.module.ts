import { type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import type { Db } from 'mongodb';
import { APP_CONFIG, APP_ROOT } from '../config/config.module.js';
import { allPages } from '../agents/planner/plan-persistence.js';
import type { AppConfig } from '../config/env.schema.js';
import { eventSlides } from '../deck/deck-slides.js';
import { eventMailReaderFor } from '../events/event-mail.js';
import { recordContextLoader } from '../events/record-context.js';
import { IntakeModule } from '../intake/intake.module.js';
import { MongoProposalsRepository } from '../intake/proposals.repository.js';
import { MongoModule } from '../mongo/mongo.module.js';
import { MONGO_DB } from '../mongo/tokens.js';
import { MongoLedger } from '../record/ledger.js';
import { EVENTS_REPOSITORY, type EventsRepository } from '../repositories/events.repository.js';
import {
  ORGANISATIONS_REPOSITORY,
  type OrganisationsRepository,
} from '../repositories/organisations.repository.js';
import { RepositoriesModule } from '../repositories/repositories.module.js';
import {
  SPEAKERS_REPOSITORY,
  type SpeakersRepository,
} from '../repositories/speakers.repository.js';
import { MongoTelegramNotesRepository } from '../repositories/telegram.repository.js';
import { RecordQueries } from './record-queries.js';
import { loopbackGuard } from './security.js';
import { RECORD_QUERIES, WEB_ROOT, WebController } from './web.controller.js';

/** M7: the local page. Reads through RecordQueries; writes only through the intake's ProposalService. */
@Module({
  imports: [MongoModule, RepositoriesModule, IntakeModule],
  controllers: [WebController],
  providers: [
    { provide: WEB_ROOT, useExisting: APP_ROOT },
    {
      provide: RECORD_QUERIES,
      inject: [
        MONGO_DB,
        APP_CONFIG,
        EVENTS_REPOSITORY,
        ORGANISATIONS_REPOSITORY,
        SPEAKERS_REPOSITORY,
        APP_ROOT,
      ],
      useFactory: (
        db: Db,
        config: AppConfig,
        events: EventsRepository,
        organisations: OrganisationsRepository,
        speakers: SpeakersRepository,
        root: string,
      ): RecordQueries => {
        const mail = eventMailReaderFor(db);
        const legacy = new MongoTelegramNotesRepository(db);
        return new RecordQueries({
          events: {
            findById: (id) => events.findById(id),
            list: () =>
              allPages((after) => events.findMany({ limit: 200, ...(after ? { after } : {}) })),
          },
          context: recordContextLoader(db, config, organisations, speakers, root),
          organisation: (id) => organisations.findById(id),
          ledger: new MongoLedger(db),
          proposals: new MongoProposalsRepository(db),
          message: (id) => mail.sender(id),
          legacyNote: async (id) => {
            const n = await legacy.findById(id);
            return n ? { text: n.text, receivedAt: n.receivedAt } : null;
          },
          slides: (ctx) => eventSlides(ctx, config.DECK_OUTPUT_DIR, root, new Date()),
          timeZone: config.EVENT_TIME_ZONE,
          now: () => new Date(),
          root,
        });
      },
    },
  ],
})
export class WebModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(loopbackGuard).forRoutes('*');
  }
}
