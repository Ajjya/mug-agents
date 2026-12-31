import { allPages } from '../agents/planner/plan-persistence.js';
import type { ContactRole } from '../domain/inbox.schema.js';
import type { SpeakersRepository } from '../repositories/speakers.repository.js';
import type { InboxConfig } from './inbox.config.js';
import type {
  ContactsRepository,
  ExcludedThreadsRepository,
  InboundMessagesRepository,
} from './repositories.js';
import { rolelessSenders, type RolelessSender } from './role-proposals.js';
import {
  type RoleImportPlan,
  type RolesFile,
  planRoleImport,
  renderRolesFile,
} from './roles-file.js';

/** What a sender IS to us, as a human says it (`inbox set-role`, `import-roles`, `export-roles`). No Gmail, no model. */
export class ContactRoles {
  constructor(
    private readonly deps: {
      inbound: InboundMessagesRepository;
      excluded: ExcludedThreadsRepository;
      contacts: ContactsRepository;
      speakers: SpeakersRepository;
      config: InboxConfig;
    },
  ) {}

  /** Senders we hold mail from who have no role, with a proposal where the evidence agrees. READS ONLY. */
  async rolelessSenders(): Promise<RolelessSender[]> {
    const excluded = new Set<string>();
    const all = await this.deps.inbound.findRecent(100_000);
    for (const threadId of new Set(all.map((m) => m.threadId))) {
      if ((await this.deps.excluded.findByThreadId(threadId))?.status === 'excluded')
        excluded.add(threadId);
    }
    const contacts = await allPages((after) =>
      this.deps.contacts.findMany({ limit: 200, ...(after ? { after } : {}) }),
    );
    const speakers = await allPages((after) =>
      this.deps.speakers.findMany({ limit: 200, ...(after ? { after } : {}) }),
    );
    return rolelessSenders({
      // an excluded thread is not read from, its subjects included
      messages: all.filter((m) => !excluded.has(m.threadId)),
      contactRoles: new Map(contacts.flatMap((c) => (c.role ? [[c.address, c.role]] : []))),
      speakerEmails: new Set(speakers.flatMap((s) => s.emails)),
      ownAddresses: this.deps.config.ownAddresses ?? [],
      documentShareSenders: this.deps.config.documentShareSenders,
    });
  }

  /** A human says what a sender IS to us. A contact is created (source `added_by_human`) if there is none. */
  async setContactRole(
    address: string,
    role: ContactRole,
    by: string,
  ): Promise<'created' | 'updated' | 'unchanged'> {
    const existing = await this.deps.contacts.findByAddress(address);
    if (existing) {
      if (existing.role === role) return 'unchanged';
      await this.deps.contacts.updateWithRetry(existing._id, () => ({ role }));
      return 'updated';
    }
    await this.deps.contacts.insert({
      address: address.trim().toLowerCase(),
      role,
      addedBy: by,
      addedAt: new Date().toISOString(),
      source: 'added_by_human',
    });
    return 'created';
  }

  /** Every stored contact's role, by address (contacts with no role are present, as undefined). */
  async storedRoles(): Promise<Map<string, ContactRole | undefined>> {
    const contacts = await allPages((after) =>
      this.deps.contacts.findMany({ limit: 200, ...(after ? { after } : {}) }),
    );
    return new Map(contacts.map((c) => [c.address, c.role]));
  }

  /**
   * `inbox import-roles`: the file's diff against the stored roles. Writes only with `write`; a role that is already
   * stored and would CHANGE is written only with `overwrite` as well, and is otherwise skipped (and listed).
   */
  async importRoles(
    file: RolesFile,
    options: { write: boolean; overwrite: boolean; by: string },
  ): Promise<{ plan: RoleImportPlan; written: number; skippedChanges: number }> {
    const plan = planRoleImport(file, await this.storedRoles());
    if (!options.write) return { plan, written: 0, skippedChanges: 0 };
    let written = 0;
    for (const a of plan.added) {
      await this.setContactRole(a.address, a.role, options.by);
      written++;
    }
    if (options.overwrite) {
      for (const c of plan.changed) {
        await this.setContactRole(c.address, c.to, options.by);
        written++;
      }
    }
    return { plan, written, skippedChanges: options.overwrite ? 0 : plan.changed.length };
  }

  /** `inbox export-roles`: every stored role, in the format import-roles reads. Reads only. */
  async exportRoles(): Promise<string> {
    const roles = new Map<string, ContactRole>();
    for (const [address, role] of await this.storedRoles()) if (role) roles.set(address, role);
    return renderRolesFile(roles);
  }
}
