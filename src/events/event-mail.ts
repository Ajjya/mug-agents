import type { Db } from 'mongodb';
import {
  MongoContactsRepository,
  MongoInboundMessagesRepository,
  type ContactsRepository,
  type InboundMessagesRepository,
} from '../inbox/repositories.js';
import { allPages } from '../agents/planner/plan-persistence.js';
import type { ContactLite } from './people.js';

/**
 * M5: the ONE file of the event record that reads anything of the inbox (test/unit/inbox-raw-body.test.ts lists it,
 * as it lists the tasks mail reader). It reads through the inbox repositories, whose every read omits the raw body,
 * and passes on `bodyRedacted` only: the text triage receives, with addresses, phone numbers and emails masked. It
 * never names the raw body, and fetches nothing from Gmail.
 */

export interface LinkedMail {
  id: string;
  subject: string;
  receivedAt: string;
  /** The stored REDACTED body. */
  text: string;
}

/**
 * M9: a linked message as the mail pass needs it: the redacted body (what the model sees), the sender as the stored
 * header gives it and the contact's role (code decides who said it and what to exclude), and the read mark.
 */
export interface MailForPass extends LinkedMail {
  eventId: string;
  threadId: string;
  from: { address: string; name?: string };
  /** The sender's contact, when the address is one: its name and role. */
  contact?: { name?: string; role?: string };
  factsReadAt?: string;
  factsPrompt?: number;
  /** The postal addresses the redaction masked in this message, read in code (never sent to a model). */
  postalAddresses?: string[];
}

export class EventMailReader {
  constructor(
    private readonly inbound: InboundMessagesRepository,
    private readonly contactsRepo: ContactsRepository,
  ) {}

  async linkedMail(eventId: string, limit = 40): Promise<LinkedMail[]> {
    const ms = await this.inbound.findLinkedToEvent(eventId, limit);
    return ms.map((m) => ({
      id: m._id,
      subject: m.subject,
      receivedAt: m.receivedAt,
      text: m.bodyRedacted,
    }));
  }

  /** M9: every message linked to one of `eventIds`, oldest first, with its sender, contact role and read mark. */
  async linkedForPass(eventIds: readonly string[]): Promise<MailForPass[]> {
    const contacts = await allPages((after) =>
      this.contactsRepo.findMany({ limit: 200, ...(after ? { after } : {}) }),
    );
    const byAddress = new Map(contacts.map((c) => [c.address.toLowerCase(), c]));
    const out: MailForPass[] = [];
    for (const eventId of eventIds)
      for (const m of await this.inbound.findLinkedToEvent(eventId, 1000)) {
        const c = byAddress.get(m.from.address.toLowerCase());
        out.push({
          id: m._id,
          eventId,
          threadId: m.threadId,
          subject: m.subject,
          receivedAt: m.receivedAt,
          text: m.bodyRedacted,
          from: { address: m.from.address, ...(m.from.name ? { name: m.from.name } : {}) },
          ...(c
            ? {
                contact: {
                  ...(c.name ? { name: c.name } : {}),
                  ...(c.role ? { role: c.role } : {}),
                },
              }
            : {}),
          ...(m.mailFactsReadAt ? { factsReadAt: m.mailFactsReadAt } : {}),
          ...(m.mailFactsPrompt ? { factsPrompt: m.mailFactsPrompt } : {}),
          ...(m.postalAddresses ? { postalAddresses: m.postalAddresses } : {}),
        });
      }
    return out.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  }

  /** M9: marks messages read for facts, after their facts were stored. The only write this reader makes. */
  async markFactsRead(ids: readonly string[], at: string, prompt: number): Promise<void> {
    for (const id of ids)
      await this.inbound.update(id, { mailFactsReadAt: at, mailFactsPrompt: prompt });
  }

  /** M9: when the newest stored message arrived, whatever it is: how the daily loop notices mail has stopped. */
  async newestReceivedAt(now: Date): Promise<string | undefined> {
    // The most recently stored messages, by when they say they were sent (a backfill can store an old one last).
    // One dated after now is not counted: it would keep the stale-mail notice silent until that date.
    return (await this.inbound.findRecent(20))
      .map((m) => m.receivedAt)
      .filter((at) => Date.parse(at) <= now.getTime())
      .sort()
      .at(-1);
  }

  /** M9: a message's date, for the claim behind a value that came from mail. */
  async receivedAt(id: string): Promise<string | undefined> {
    const m = /^[0-9a-f]{24}$/i.test(id) ? await this.inbound.findById(id) : null;
    return m?.receivedAt;
  }

  /** M7: a linked message's sender (name, else address) and date, for a mail source on the page. */
  async sender(id: string): Promise<{ from: string; receivedAt: string } | null> {
    const m = /^[0-9a-f]{24}$/i.test(id) ? await this.inbound.findById(id) : null;
    return m ? { from: m.from.name?.trim() || m.from.address, receivedAt: m.receivedAt } : null;
  }

  /** Every contact, without its address. */
  async contacts(): Promise<ContactLite[]> {
    const all = await allPages((after) =>
      this.contactsRepo.findMany({ limit: 200, ...(after ? { after } : {}) }),
    );
    return all.map((c) => ({
      _id: c._id,
      ...(c.name ? { name: c.name } : {}),
      ...(c.role ? { role: c.role } : {}),
    }));
  }
}

/**
 * The reader over the application's own Mongo database. Built here, so the event CLI never imports an inbox module
 * itself.
 */
export function eventMailReaderFor(db: Db): EventMailReader {
  return new EventMailReader(
    new MongoInboundMessagesRepository(db),
    new MongoContactsRepository(db),
  );
}
