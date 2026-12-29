import type { Db } from 'mongodb';
import {
  ProposalInputSchema,
  ProposalPatchSchema,
  ProposalSchema,
  type Proposal,
  type ProposalInput,
  type ProposalPatch,
} from '../domain/proposal.schema.js';
import { isoDate, toStorage } from '../domain/common.js';
import { COLLECTIONS } from '../mongo/indexes.js';
import { BaseRepository, type Repository } from '../repositories/base.repository.js';

export const PROPOSALS_REPOSITORY = Symbol('PROPOSALS_REPOSITORY');

export interface ProposalsRepository extends Repository<ProposalInput, Proposal, ProposalPatch> {
  findByTelegramUpdate(updateId: number): Promise<Proposal | null>;
  findByClientId(clientId: string): Promise<Proposal | null>;
  /** Proposals changed at or after `since` (ISO), oldest change first: what a surface polls. */
  changedSince(since: string): Promise<Proposal[]>;
  /** Every proposal not yet settled, oldest first. */
  open(): Promise<Proposal[]>;
  /** Every proposal, oldest first (the feed). */
  list(): Promise<Proposal[]>;
}

export class MongoProposalsRepository
  extends BaseRepository<
    typeof ProposalInputSchema,
    typeof ProposalSchema,
    typeof ProposalPatchSchema
  >
  implements ProposalsRepository
{
  constructor(db: Db) {
    super(db.collection(COLLECTIONS.proposals), {
      input: ProposalInputSchema,
      doc: ProposalSchema,
      patch: ProposalPatchSchema,
    });
  }
  async findByTelegramUpdate(updateId: number): Promise<Proposal | null> {
    return (await this.findWhere({ 'origin.updateId': updateId }, { limit: 1 })).items[0] ?? null;
  }
  async findByClientId(clientId: string): Promise<Proposal | null> {
    return (await this.findWhere({ 'origin.clientId': clientId }, { limit: 1 })).items[0] ?? null;
  }
  async changedSince(since: string): Promise<Proposal[]> {
    return await this.every({ updatedAt: { $gte: toStorage(isoDate, since) } });
  }
  async open(): Promise<Proposal[]> {
    return await this.every({
      state: { $in: ['reading', 'pending', 'awaiting_title', 'writing'] },
    });
  }
  async list(): Promise<Proposal[]> {
    return await this.every({});
  }
  private async every(filter: Record<string, unknown>): Promise<Proposal[]> {
    const out: Proposal[] = [];
    let after: string | undefined;
    do {
      const page = await this.findWhere(filter, { limit: 200, ...(after ? { after } : {}) });
      out.push(...page.items);
      after = page.nextCursor;
    } while (after);
    return out;
  }
}
