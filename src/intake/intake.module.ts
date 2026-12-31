import { MongoApprovalRequestsRepository } from '../approvals/approvals.repository.js';
import { isSpeakerReview } from '../approvals/approval.schema.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Module } from '@nestjs/common';
import type { Db } from 'mongodb';
import { allPages } from '../agents/planner/plan-persistence.js';
import { APP_CONFIG, APP_ROOT } from '../config/config.module.js';
import type { AppConfig } from '../config/env.schema.js';
import { eventSlides } from '../deck/deck-slides.js';
import { EventAdmin } from '../events/event-admin.js';
import { Publications } from '../events/publications.js';
import { eventMailReaderFor } from '../events/event-mail.js';
import { readiness, renderReadiness, wants } from '../events/readiness.js';
import { recordContextLoader } from '../events/record-context.js';
import { extractNote } from '../events/speaker-intake.js';
import { MongoThreadLock } from '../graph/thread-lock.js';
import { STRUCTURED_CALL } from '../llm/llm.module.js';
import type { StructuredCall } from '../llm/structured.js';
import { MongoModule } from '../mongo/mongo.module.js';
import { MONGO_DB } from '../mongo/tokens.js';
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
import { MongoLedger } from '../record/ledger.js';
import { MongoMailFactsRepository } from './mail/facts.repository.js';
import { MailPass } from './mail/mail-pass.js';
import { mailToApply, settleMailFacts } from './mail/settle.js';
import { applyFields, applyNote } from './note/apply.js';
import { ProposalService, type IntakeWorld } from './proposal.service.js';
import { MongoProposalsRepository } from './proposals.repository.js';
import { readReceiptFile, writeReceipt } from './receipt/receipt.js';
import { prepareLogo } from '../events/logo-image.js';
import { writeLogo } from './logo.js';

/**
 * M7: the intake as a Nest provider. The app (the page) and the Telegram bot's process both get THIS
 * ProposalService from the container: one implementation, two transports.
 */

export const INTAKE_WORLD = Symbol('INTAKE_WORLD');

/** M9: the daily mail pass, over the same ProposalService the bot and the page use. */
export function mailPassFor(
  db: Db,
  config: AppConfig,
  call: StructuredCall,
  world: IntakeWorld,
  intake: ProposalService,
): MailPass {
  const list = (v: string): string[] =>
    v
      .split(',')
      .map((x) => x.trim().toLowerCase())
      .filter((x) => x !== '');
  const own = [config.ORGANISER_EMAIL, config.IMAP_USER].filter(
    (x): x is string => x !== undefined,
  );
  return new MailPass({
    world,
    reader: eventMailReaderFor(db),
    facts: new MongoMailFactsRepository(db),
    intake,
    ledger: new MongoLedger(db),
    call,
    relaySenders: list(config.INBOX_RELAY_SENDERS),
    ownAddresses: own.map((x) => x.toLowerCase()),
    cap: config.MAIL_ITEMS_PER_EVENT_PER_RUN,
    timeZone: config.EVENT_TIME_ZONE,
    now: () => new Date(),
    log: (line) => {
      console.log(`${new Date().toISOString()} ${line}`);
    },
  });
}

/** What the intake reads of the record, and `missing` for one event. Reads only. */
function intakeWorld(
  db: Db,
  config: AppConfig,
  events: EventsRepository,
  organisations: OrganisationsRepository,
  speakers: SpeakersRepository,
  root = process.cwd(),
): IntakeWorld {
  const admin = new EventAdmin(events, config.EVENT_TIME_ZONE);
  const context = recordContextLoader(db, config, organisations, speakers, root);
  return {
    events: () => admin.list(),
    event: (id) => admin.find(id),
    organisations: () =>
      allPages((after) => organisations.findMany({ limit: 200, ...(after ? { after } : {}) })),
    speakers: () =>
      allPages((after) => speakers.findMany({ limit: 200, ...(after ? { after } : {}) })),
    wants: async (e) => wants(await context(e), new Date()),
    // M8: the drafts waiting for approval to each speaker of an event, listed with a retraction (never rejected by it).
    waitingDrafts: async (eventId) => {
      const requests = new MongoApprovalRequestsRepository(db);
      const pending = await allPages((after) =>
        requests.findByStatus('pending', { limit: 200, ...(after ? { after } : {}) }),
      );
      const out = new Map<string, string[]>();
      for (const r of pending) {
        if (r.eventId.toLowerCase() !== eventId.toLowerCase() || !isSpeakerReview(r.payload))
          continue;
        for (const d of r.payload.drafts) {
          const k = d.speakerId.toLowerCase();
          const ids = out.get(k) ?? [];
          if (!ids.includes(r._id)) out.set(k, [...ids, r._id]);
        }
      }
      return out;
    },
    missing: async (e) => {
      const ctx = await context(e);
      const draftPending = existsSync(
        join(root, 'private', 'events', e._id, 'receipts', 'draft.json'),
      );
      return renderReadiness(readiness(ctx, new Date(), { draftPending }));
    },
  };
}

@Module({
  imports: [MongoModule, RepositoriesModule],
  providers: [
    {
      provide: INTAKE_WORLD,
      inject: [
        MONGO_DB,
        APP_CONFIG,
        EVENTS_REPOSITORY,
        ORGANISATIONS_REPOSITORY,
        SPEAKERS_REPOSITORY,
        APP_ROOT,
      ],
      useFactory: intakeWorld,
    },
    {
      provide: Publications,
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
      ): Publications =>
        new Publications({
          admin: new EventAdmin(events, config.EVENT_TIME_ZONE),
          context: recordContextLoader(db, config, organisations, speakers, root),
          now: () => new Date(),
          root,
          slides: (ctx) => eventSlides(ctx, config.DECK_OUTPUT_DIR, root, new Date()),
        }),
    },
    {
      provide: ProposalService,
      inject: [
        MONGO_DB,
        APP_CONFIG,
        EVENTS_REPOSITORY,
        ORGANISATIONS_REPOSITORY,
        SPEAKERS_REPOSITORY,
        STRUCTURED_CALL,
        INTAKE_WORLD,
        APP_ROOT,
      ],
      useFactory: (
        db: Db,
        config: AppConfig,
        events: EventsRepository,
        organisations: OrganisationsRepository,
        speakers: SpeakersRepository,
        call: StructuredCall,
        world: IntakeWorld,
        root: string,
      ): ProposalService => {
        const admin = new EventAdmin(events, config.EVENT_TIME_ZONE);
        const timeZone = config.EVENT_TIME_ZONE;
        return new ProposalService({
          proposals: new MongoProposalsRepository(db),
          world,
          admin,
          extract: async (note) => (await extractNote(call, note)).value,
          applyNote: (note) =>
            applyNote(note, {
              admin,
              organisations,
              speakers,
              timeZone,
              now: () => new Date(),
              root,
            }),
          applyMail: (input) =>
            applyFields(mailToApply(input), {
              admin,
              organisations,
              speakers,
              timeZone,
              now: () => new Date(),
            }),
          settleMailFacts: (outcomes) =>
            settleMailFacts(new MongoMailFactsRepository(db), outcomes, () => new Date()),
          readReceipt: (abs, opts) => readReceiptFile(abs, call, opts),
          writeReceipt: (id, payload, event) => writeReceipt(id, payload, event, { admin, root }),
          prepareLogo: (bytes) => prepareLogo(bytes),
          writeLogo: (id, payload, surface) =>
            writeLogo(id, payload, surface, { organisations, root, now: () => new Date() }),
          lock: new MongoThreadLock(db),
          timeZone,
          now: () => new Date(),
          log: (line) => {
            console.log(`${new Date().toISOString()} ${line}`);
          },
          root,
        });
      },
    },
  ],
  exports: [ProposalService, Publications, INTAKE_WORLD],
})
export class IntakeModule {}
