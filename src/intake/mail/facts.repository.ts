import type { Db } from 'mongodb';
import { toStorage } from '../../domain/common.js';
import {
  MailFactInputSchema,
  MailFactPatchSchema,
  MailFactSchema,
  type MailFact,
  type MailFactInput,
  type MailFactPatch,
  type MailFactState,
} from '../../domain/mail.schema.js';
import { entityId } from '../../domain/common.js';
import { COLLECTIONS } from '../../mongo/indexes.js';
import { BaseRepository, type Repository } from '../../repositories/base.repository.js';

/**
 * M9: `mail_facts`. One document per (event, field, subject, value); the unique index makes the same fact from two
 * messages one document. Never deleted: a declined fact stays, so it is never offered again.
 */
export interface MailFactsRepository extends Repository<MailFactInput, MailFact, MailFactPatch> {
  forEvent(eventId: string): Promise<MailFact[]>;
  inStates(states: readonly MailFactState[]): Promise<MailFact[]>;
}

export class MongoMailFactsRepository
  extends BaseRepository<
    typeof MailFactInputSchema,
    typeof MailFactSchema,
    typeof MailFactPatchSchema
  >
  implements MailFactsRepository
{
  constructor(db: Db) {
    super(db.collection(COLLECTIONS.mailFacts), {
      input: MailFactInputSchema,
      doc: MailFactSchema,
      patch: MailFactPatchSchema,
    });
  }
  async forEvent(eventId: string): Promise<MailFact[]> {
    return await this.every({ eventId: toStorage(entityId, eventId) });
  }
  async inStates(states: readonly MailFactState[]): Promise<MailFact[]> {
    return await this.every({ state: { $in: [...states] } });
  }
  private async every(filter: Record<string, unknown>): Promise<MailFact[]> {
    const out: MailFact[] = [];
    let after: string | undefined;
    do {
      const page = await this.findWhere(filter, { limit: 200, ...(after ? { after } : {}) });
      out.push(...page.items);
      after = page.nextCursor;
    } while (after);
    return out;
  }
}
