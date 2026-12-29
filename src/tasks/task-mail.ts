import type { Provider } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/env.schema.js';
import type { EntityId } from '../domain/common.js';
import {
  INBOUND_MESSAGES_REPOSITORY,
  MongoInboundMessagesRepository,
  type InboundMessagesRepository,
} from '../inbox/repositories.js';
import { extractionGate, type ExtractionGate } from './extract.js';
import { tasksConfig } from './tasks.config.js';

/**
 * M4c: the ONE place outside the inbox where tasks read stored mail (a named exception in inbox-raw-body.test.ts).
 * It reads through the inbox repository, whose every read leaves the raw body out, and hands on the REDACTED
 * body (`bodyRedacted`, what triage is given) of a message the gate admits, and nothing of the others.
 */
export interface MailForTasks {
  id: EntityId;
  gmailId: string;
  threadId: string;
  receivedAt: string;
  linkedEventId?: string;
  gate: ExtractionGate;
  /** Extracted already, by an earlier `tasks extract --write`. */
  extracted: boolean;
  /** Present only when the gate admits the message. */
  bodyRedacted?: string;
}

/** What `tasks show` prints for each message that asked. */
export interface AskingMessage {
  gmailId: string;
  receivedAt: string;
  from: string;
  subject: string;
}

export class TaskMail {
  constructor(
    private readonly inbound: InboundMessagesRepository,
    private readonly ownAddresses: readonly string[],
  ) {}

  /** Every stored message, oldest first, with the gate decided. */
  async list(): Promise<MailForTasks[]> {
    const all = await this.inbound.findRecent(100_000);
    return all
      .map((m): MailForTasks => {
        const gate = extractionGate(m, this.ownAddresses);
        return {
          id: m._id,
          gmailId: m.gmailId,
          threadId: m.threadId,
          receivedAt: m.receivedAt,
          ...(m.linkedEventId ? { linkedEventId: m.linkedEventId } : {}),
          gate,
          extracted: m.tasksExtractedAt !== undefined,
          ...(gate.extract ? { bodyRedacted: m.bodyRedacted } : {}),
        };
      })
      .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  }

  async markExtracted(id: EntityId, at: string): Promise<void> {
    await this.inbound.update(id, { tasksExtractedAt: at });
  }

  async describe(gmailIds: readonly string[]): Promise<Map<string, AskingMessage>> {
    const out = new Map<string, AskingMessage>();
    for (const g of gmailIds) {
      const m = await this.inbound.findByGmailId(g);
      if (m) {
        out.set(g, {
          gmailId: g,
          receivedAt: m.receivedAt,
          from: m.from.name?.trim() || m.from.address,
          subject: m.subject,
        });
      }
    }
    return out;
  }
}

export const TASK_MAIL = Symbol('TASK_MAIL');

/** The stored-mail reader, over the inbox's own repository (the same one the drafts module reads through). */
export const TASK_MAIL_PROVIDERS: Provider[] = [
  { provide: INBOUND_MESSAGES_REPOSITORY, useClass: MongoInboundMessagesRepository },
  {
    provide: TASK_MAIL,
    inject: [INBOUND_MESSAGES_REPOSITORY, APP_CONFIG],
    useFactory: (inbound: InboundMessagesRepository, c: AppConfig) =>
      new TaskMail(inbound, tasksConfig(c).ownAddresses),
  },
];
