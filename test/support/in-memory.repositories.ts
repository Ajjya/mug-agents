import type { MailTransportName } from '../../src/domain/mail-transport.js';
import { InMemoryLedger, ledgered } from '../../src/record/ledger.js';
import {
  ProposalInputSchema,
  ProposalPatchSchema,
  ProposalSchema,
  type Proposal,
} from '../../src/domain/proposal.schema.js';
import type { ProposalsRepository } from '../../src/intake/proposals.repository.js';
import {
  currentDeclaration,
  declareWrite,
  type WriteDeclaration,
} from '../../src/record/provenance.js';

import { isDeepStrictEqual } from 'node:util';
import {
  TelegramCursorInputSchema,
  TelegramCursorPatchSchema,
  TelegramCursorSchema,
  TelegramNoteInputSchema,
  TelegramNotePatchSchema,
  TelegramNoteSchema,
  TelegramMessageInputSchema,
  TelegramMessagePatchSchema,
  TelegramMessageSchema,
  type TelegramCursor,
  type TelegramMessage,
  type TelegramNote,
} from '../../src/domain/telegram.schema.js';
import type {
  TelegramCursorStore,
  TelegramMessagesStore,
  TelegramNotesRepository,
} from '../../src/repositories/telegram.repository.js';
import {
  ApprovalDecisionInputSchema,
  ApprovalDecisionPatchSchema,
  ApprovalDecisionSchema,
  type ApprovalDecision,
  ApprovalRequestInputSchema,
  ApprovalRequestPatchSchema,
  ApprovalRequestSchema,
  type ApprovalRequest,
  type ApprovalRequestStatus,
} from '../../src/approvals/approval.schema.js';
import type {
  ApprovalDecisionsRepository,
  ApprovalRequestsRepository,
} from '../../src/approvals/approvals.repository.js';
import { z } from 'zod';
import {
  type EntityId,
  entityId,
  fromStorage,
  isEntityId,
  isoDate,
  newEntityId,
  nonEmpty,
  toStorage,
} from '../../src/domain/common.js';
import {
  EventInputSchema,
  EventPatchSchema,
  EventSchema,
  type Event,
  type EventInput,
  type EventPatch,
  type EventPhase,
} from '../../src/domain/event.schema.js';
import {
  OrganisationInputSchema,
  OrganisationPatchSchema,
  OrganisationSchema,
  type Organisation,
  type OrganisationInput,
  type OrganisationKind,
  type OrganisationPatch,
} from '../../src/domain/organisation.schema.js';
import {
  SPEAKER_HANDLE_RE,
  SpeakerInputSchema,
  SpeakerPatchSchema,
  SpeakerSchema,
  type Speaker,
  type SpeakerInput,
  type SpeakerPatch,
} from '../../src/domain/speaker.schema.js';
import {
  TaskInputSchema,
  TaskStatusSchema,
  TaskPatchSchema,
  TaskSchema,
  type Task,
  type TaskStatus,
} from '../../src/domain/task.schema.js';
import {
  DEFAULT_PAGE_SIZE,
  InvalidPatchError,
  applyPatch,
  unsetOf,
  MAX_PAGE_SIZE,
  DuplicateKeyError,
  SetOnceViolationError,
  VersionConflictError,
  updateWithRetry,
  type UpdateWithRetryOptions,
  type DocOf,
  type FindManyOptions,
  type Page,
  type Repository,
  type RepositorySchemas,
} from '../../src/repositories/base.repository.js';
import type { EventsRepository } from '../../src/repositories/events.repository.js';
import type { OrganisationsRepository } from '../../src/repositories/organisations.repository.js';
import {
  normaliseEmail,
  type SpeakersRepository,
} from '../../src/repositories/speakers.repository.js';
import type { TasksRepository } from '../../src/repositories/tasks.repository.js';
import type { MessagesRepository } from '../../src/repositories/messages.repository.js';
import {
  MessageInputSchema,
  MESSAGE_SET_ONCE_FIELDS,
  MessagePatchSchema,
  MessageSchema,
  type Message,
  type MessageStatus,
} from '../../src/domain/message.schema.js';

type AnyObjectSchema = z.ZodObject;
type Doc = { _id: EntityId; version: number; createdAt: string; updatedAt: string };

/** Validate + normalise exactly like a write/read through MongoDB does (trim, lower-case, ...). */
function roundTrip<S extends AnyObjectSchema>(schema: S, value: z.output<S>): z.output<S> {
  const result = fromStorage(schema, toStorage(schema, value));
  if (!result.success) throw result.error;
  return result.data;
}

/**
 * In-memory implementation of the repository contract for tests of code that depends on the
 * interface (agent tools, graph nodes). It applies the same schemas and rules as the Mongo one;
 * test/integration/repositories.test.ts and test/unit/repositories.fake.test.ts run one shared
 * contract suite against both.
 */
export class InMemoryRepository<
  TInputSchema extends AnyObjectSchema,
  TDocSchema extends AnyObjectSchema,
  TPatchSchema extends AnyObjectSchema,
> implements Repository<z.output<TInputSchema>, DocOf<TDocSchema>, z.output<TPatchSchema>> {
  private readonly docs = new Map<string, DocOf<TDocSchema> & Doc>();

  constructor(
    private readonly schemas: RepositorySchemas<TInputSchema, TDocSchema, TPatchSchema>,
  ) {}

  async insert(input: z.output<TInputSchema>): Promise<DocOf<TDocSchema>> {
    return await this.insertAs(newEntityId(), input);
  }

  protected madeFrom(_id: EntityId, input: z.output<TInputSchema>): DocOf<TDocSchema> {
    toStorage(this.schemas.input, input);
    const now = new Date().toISOString();
    const doc = { ...input, _id, version: 1, createdAt: now, updatedAt: now };
    return roundTrip(this.schemas.doc, doc as unknown as DocOf<TDocSchema>) as DocOf<TDocSchema>;
  }

  protected patched(before: DocOf<TDocSchema>, patch: z.output<TPatchSchema>): DocOf<TDocSchema> {
    roundTrip(this.schemas.patch, patch);
    const doc = { ...applyPatch(before, patch), version: before.version + 1 };
    return roundTrip(this.schemas.doc, doc as unknown as DocOf<TDocSchema>) as DocOf<TDocSchema>;
  }

  protected async insertAs(
    _id: EntityId,
    input: z.output<TInputSchema>,
  ): Promise<DocOf<TDocSchema>> {
    toStorage(this.schemas.input, input);
    const now = new Date().toISOString();
    const doc = roundTrip(this.schemas.doc, {
      ...input,
      _id,
      version: 1,
      createdAt: now,
      updatedAt: now,
    } as unknown as DocOf<TDocSchema>) as DocOf<TDocSchema> & Doc;
    this.beforeWrite(doc, undefined);
    this.docs.set(doc._id, doc);
    return structuredClone(doc);
  }

  async findById(id: EntityId): Promise<DocOf<TDocSchema> | null> {
    const doc = isEntityId(id) ? this.docs.get(id.toLowerCase()) : undefined;
    return doc ? structuredClone(doc) : null;
  }

  async findMany(options: FindManyOptions = {}): Promise<Page<DocOf<TDocSchema>>> {
    return this.where(() => true, options);
  }

  async updateById(
    id: EntityId,
    patch: z.output<TPatchSchema>,
    expectedVersion: number,
  ): Promise<DocOf<TDocSchema> | null> {
    if (!isEntityId(id)) return null;
    const normalised = roundTrip(this.schemas.patch, patch) as Record<string, unknown>;
    const set = Object.fromEntries(Object.entries(normalised).filter(([, v]) => v !== undefined));
    const unset = unsetOf(patch as object).filter((k) => !(k in set));
    if (Object.keys(set).length === 0 && unset.length === 0) {
      throw new InvalidPatchError('Patch must contain at least one field');
    }
    const current = this.docs.get(id.toLowerCase());
    if (!current) return null;
    if (current.version !== expectedVersion) {
      throw new VersionConflictError(id, expectedVersion);
    }
    const stored = current as Record<string, unknown>;
    const changed = (this.schemas.setOnce ?? []).find(
      (f) => f in set && stored[f] !== undefined && !isDeepStrictEqual(stored[f], set[f]),
    );
    if (changed) throw new SetOnceViolationError('(in memory)', id, changed);
    const merged: Record<string, unknown> = { ...current, ...set };
    for (const k of unset) Reflect.deleteProperty(merged, k);
    const next = roundTrip(this.schemas.doc, {
      ...merged,
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
    } as unknown as DocOf<TDocSchema>) as DocOf<TDocSchema> & Doc;
    this.beforeWrite(next, current);
    this.docs.set(next._id, next);
    return structuredClone(next);
  }

  updateWithRetry(
    id: EntityId,
    mutate: (doc: DocOf<TDocSchema>) => z.output<TPatchSchema> | Promise<z.output<TPatchSchema>>,
    options?: UpdateWithRetryOptions,
  ): Promise<DocOf<TDocSchema> | null> {
    return updateWithRetry<DocOf<TDocSchema>, z.output<TPatchSchema>>(this, id, mutate, options);
  }

  async count(): Promise<number> {
    return this.docs.size;
  }

  /** Hook for uniqueness rules that MongoDB enforces with indexes. */
  protected beforeWrite(
    _next: DocOf<TDocSchema> & Doc,
    _previous: (DocOf<TDocSchema> & Doc) | undefined,
  ): void {}

  protected all(): (DocOf<TDocSchema> & Doc)[] {
    return [...this.docs.values()];
  }

  protected where(
    predicate: (doc: DocOf<TDocSchema> & Doc) => boolean,
    options: FindManyOptions = {},
  ): Page<DocOf<TDocSchema>> {
    const requested = options.limit ?? DEFAULT_PAGE_SIZE;
    const limit = Number.isFinite(requested)
      ? Math.min(Math.max(Math.trunc(requested), 1), MAX_PAGE_SIZE)
      : DEFAULT_PAGE_SIZE;
    const order = options.sort ?? 'asc';
    if (options.after !== undefined && !isEntityId(options.after)) {
      throw new Error(`Invalid entity id: ${JSON.stringify(options.after)}`);
    }
    const after = options.after?.toLowerCase();
    // ObjectId hex strings sort lexicographically in creation order.
    const matching = this.all()
      .filter(predicate)
      .sort((a, b) => (a._id < b._id ? -1 : 1) * (order === 'asc' ? 1 : -1))
      .filter((d) => after === undefined || (order === 'asc' ? d._id > after : d._id < after));
    const items = matching.slice(0, limit).map((d) => structuredClone(d));
    const last = items.at(-1);
    return matching.length > limit && last ? { items, nextCursor: last._id } : { items };
  }
}

export class InMemoryEventsRepository
  extends InMemoryRepository<typeof EventInputSchema, typeof EventSchema, typeof EventPatchSchema>
  implements EventsRepository
{
  /** The same rule as the Mongo repository: every write declared, and recorded in the ledger. */
  readonly ledger = new InMemoryLedger();
  override async insert(input: EventInput): Promise<Event> {
    const id = newEntityId();
    return (await orFixture(this.fixture, () =>
      ledgered<Event>(this.ledger, 'event', {
        before: null,
        after: () => this.madeFrom(id, input),
        write: () => super.insertAs(id, input),
        versionNow: () => Promise.resolve(undefined),
      }),
    )) as Event;
  }
  override async updateById(
    id: string,
    patch: EventPatch,
    expectedVersion: number,
  ): Promise<Event | null> {
    const before = await this.findById(id);
    if (!before) return null;
    return await orFixture(this.fixture, () =>
      ledgered<Event>(this.ledger, 'event', {
        before,
        expectedVersion,
        after: () => this.patched(before, patch),
        write: () => super.updateById(id, patch, expectedVersion),
        versionNow: async () => (await this.findById(id))?.version,
      }),
    );
  }
  constructor(private readonly fixture?: WriteDeclaration) {
    super({ input: EventInputSchema, doc: EventSchema, patch: EventPatchSchema });
  }
  async findByPhase(phase: EventPhase, options?: FindManyOptions): Promise<Page<Event>> {
    const valid = EventInputSchema.shape.phase.parse(phase);
    return this.where((d) => d.phase === valid, options);
  }
  async findByDateRange(
    fromIso: string,
    toIso: string,
    options?: FindManyOptions,
  ): Promise<Page<Event>> {
    const from = toStorage(isoDate, fromIso).getTime();
    const to = toStorage(isoDate, toIso).getTime();
    return this.where((d) => {
      if (d.date === undefined) return false;
      const t = new Date(d.date).getTime();
      return t >= from && t < to;
    }, options);
  }
}

export class InMemorySpeakersRepository
  extends InMemoryRepository<
    typeof SpeakerInputSchema,
    typeof SpeakerSchema,
    typeof SpeakerPatchSchema
  >
  implements SpeakersRepository
{
  /** M8: the same rule as the Mongo repository: every write declared, and recorded in the ledger. */
  readonly ledger = new InMemoryLedger();
  override async insert(input: SpeakerInput): Promise<Speaker> {
    const id = newEntityId();
    return (await orFixture(this.fixture, () =>
      ledgered<Speaker>(this.ledger, 'speaker', {
        before: null,
        after: () => this.madeFrom(id, input),
        write: () => super.insertAs(id, input),
        versionNow: () => Promise.resolve(undefined),
      }),
    )) as Speaker;
  }
  override async updateById(
    id: string,
    patch: SpeakerPatch,
    expectedVersion: number,
  ): Promise<Speaker | null> {
    const before = await this.findById(id);
    if (!before) return null;
    return await orFixture(this.fixture, () =>
      ledgered<Speaker>(this.ledger, 'speaker', {
        before,
        expectedVersion,
        after: () => this.patched(before, patch),
        write: () => super.updateById(id, patch, expectedVersion),
        versionNow: async () => (await this.findById(id))?.version,
      }),
    );
  }
  constructor(private readonly fixture?: WriteDeclaration) {
    super({ input: SpeakerInputSchema, doc: SpeakerSchema, patch: SpeakerPatchSchema });
  }
  /** MongoDB enforces these with the unique indexes on emails and handle. */
  protected override beforeWrite(next: Speaker): void {
    const others = this.all().filter((s) => s._id !== next._id);
    if (next.emails.some((e) => others.some((s) => s.emails.includes(e)))) {
      throw new DuplicateKeyError('speakers', { emails: 1 });
    }
    if (next.handle !== undefined && others.some((s) => s.handle === next.handle)) {
      throw new DuplicateKeyError('speakers', { handle: 1 });
    }
  }
  async findByEmail(email: string): Promise<Speaker | null> {
    const normalised = normaliseEmail(email);
    if (normalised === null) return null;
    return (
      (await this.findMany({ limit: MAX_PAGE_SIZE })).items.find((s) =>
        s.emails.includes(normalised),
      ) ?? null
    );
  }
  async findByEventId(eventId: EntityId, options?: FindManyOptions): Promise<Page<Speaker>> {
    if (!isEntityId(eventId)) return { items: [] };
    const id = eventId.toLowerCase();
    return this.where((d) => d.perEvent.some((p) => p.eventId.toLowerCase() === id), options);
  }
  async findByHandle(handle: string): Promise<Speaker | null> {
    if (typeof handle !== 'string' || !SPEAKER_HANDLE_RE.test(handle)) return null;
    return this.where((d) => d.handle === handle, { limit: 1 }).items[0] ?? null;
  }
}

export class InMemoryOrganisationsRepository
  extends InMemoryRepository<
    typeof OrganisationInputSchema,
    typeof OrganisationSchema,
    typeof OrganisationPatchSchema
  >
  implements OrganisationsRepository
{
  /** The same rule as the Mongo repository: every write declared, and recorded in the ledger. */
  readonly ledger = new InMemoryLedger();
  override async insert(input: OrganisationInput): Promise<Organisation> {
    const id = newEntityId();
    return (await orFixture(this.fixture, () =>
      ledgered<Organisation>(this.ledger, 'organisation', {
        before: null,
        after: () => this.madeFrom(id, input),
        write: () => super.insertAs(id, input),
        versionNow: () => Promise.resolve(undefined),
      }),
    )) as Organisation;
  }
  override async updateById(
    id: string,
    patch: OrganisationPatch,
    expectedVersion: number,
  ): Promise<Organisation | null> {
    const before = await this.findById(id);
    if (!before) return null;
    return await orFixture(this.fixture, () =>
      ledgered<Organisation>(this.ledger, 'organisation', {
        before,
        expectedVersion,
        after: () => this.patched(before, patch),
        write: () => super.updateById(id, patch, expectedVersion),
        versionNow: async () => (await this.findById(id))?.version,
      }),
    );
  }
  constructor(private readonly fixture?: WriteDeclaration) {
    super({
      input: OrganisationInputSchema,
      doc: OrganisationSchema,
      patch: OrganisationPatchSchema,
    });
  }
  async findByKind(kind: OrganisationKind, options?: FindManyOptions): Promise<Page<Organisation>> {
    const valid = OrganisationInputSchema.shape.kind.parse(kind);
    return this.where((d) => d.kind === valid, options);
  }
  async findByNameAndKind(name: string, kind: OrganisationKind): Promise<Organisation | null> {
    const page = await this.findByKind(kind, { limit: 1000 });
    return page.items.find((d) => d.name === name) ?? null;
  }
}

export class InMemoryTasksRepository
  extends InMemoryRepository<typeof TaskInputSchema, typeof TaskSchema, typeof TaskPatchSchema>
  implements TasksRepository
{
  constructor() {
    super({ input: TaskInputSchema, doc: TaskSchema, patch: TaskPatchSchema });
  }
  async findByStatus(status: TaskStatus, options?: FindManyOptions): Promise<Page<Task>> {
    const valid = TaskStatusSchema.parse(status);
    return this.where((d) => d.status === valid, options);
  }
  async findDueBefore(iso: string, options?: FindManyOptions): Promise<Page<Task>> {
    const limit = toStorage(isoDate, iso).getTime();
    return this.where((d) => d.dueAt !== undefined && new Date(d.dueAt).getTime() < limit, options);
  }
  async findByEventId(eventId: EntityId, options?: FindManyOptions): Promise<Page<Task>> {
    toStorage(entityId, eventId); // same validation as the Mongo repository (throws ZodError)
    return this.where((d) => d.relatedEventId === eventId.toLowerCase(), options);
  }
  /** Same rule as the partial unique index on idempotencyKey. */
  protected override beforeWrite(next: Task, previous: Task | undefined): void {
    const key = next.idempotencyKey;
    if (key === undefined) return;
    const others = this.all().filter((d) => d._id !== (previous?._id ?? next._id));
    if (others.some((d) => d.idempotencyKey === key)) {
      throw new DuplicateKeyError('tasks', { idempotencyKey: 1 });
    }
  }
  async findByIdempotencyKey(key: string): Promise<Task | null> {
    const valid = nonEmpty.parse(key);
    return this.all().find((d) => d.idempotencyKey === valid) ?? null;
  }
  async findByMilestoneKey(key: string): Promise<Task[]> {
    const valid = nonEmpty.parse(key);
    const out: Task[] = [];
    let after: string | undefined;
    do {
      const page = this.where((d) => d.milestoneKey === valid, {
        limit: 200,
        ...(after ? { after } : {}),
      });
      out.push(...page.items);
      after = page.nextCursor;
    } while (after);
    return out;
  }
}

export class InMemoryApprovalRequestsRepository
  extends InMemoryRepository<
    typeof ApprovalRequestInputSchema,
    typeof ApprovalRequestSchema,
    typeof ApprovalRequestPatchSchema
  >
  implements ApprovalRequestsRepository
{
  constructor() {
    super({
      input: ApprovalRequestInputSchema,
      doc: ApprovalRequestSchema,
      patch: ApprovalRequestPatchSchema,
    });
  }
  /** Same rule as the unique index (threadId, runId, nodeName). */
  protected override beforeWrite(
    next: ApprovalRequest,
    previous: ApprovalRequest | undefined,
  ): void {
    const clash = this.all().find(
      (d) =>
        d._id !== previous?._id &&
        d.threadId === next.threadId &&
        d.runId === next.runId &&
        d.nodeName === next.nodeName,
    );
    if (clash) {
      throw new DuplicateKeyError('approval_requests', { threadId: 1, runId: 1, nodeName: 1 });
    }
  }
  async findByStatus(
    status: ApprovalRequestStatus,
    options?: FindManyOptions,
  ): Promise<Page<ApprovalRequest>> {
    const valid = ApprovalRequestInputSchema.shape.status.parse(status);
    return this.where((d) => d.status === valid, options);
  }
  async findByKey(
    threadId: string,
    runId: string,
    nodeName: string,
  ): Promise<ApprovalRequest | null> {
    const nonEmptyText = z.string().min(1);
    nonEmptyText.parse(threadId);
    nonEmptyText.parse(runId);
    nonEmptyText.parse(nodeName);
    const found = this.where(
      (d) => d.threadId === threadId && d.runId === runId && d.nodeName === nodeName,
      { limit: 1 },
    );
    return found.items[0] ?? null;
  }
  async findByThread(threadId: string, options?: FindManyOptions): Promise<Page<ApprovalRequest>> {
    return this.where((d) => d.threadId === threadId, options);
  }
}

export class InMemoryApprovalDecisionsRepository
  extends InMemoryRepository<
    typeof ApprovalDecisionInputSchema,
    typeof ApprovalDecisionSchema,
    typeof ApprovalDecisionPatchSchema
  >
  implements ApprovalDecisionsRepository
{
  constructor() {
    super({
      input: ApprovalDecisionInputSchema,
      doc: ApprovalDecisionSchema,
      patch: ApprovalDecisionPatchSchema,
    });
  }
  /** Same rule as the unique index (requestId): one decision per request. */
  protected override beforeWrite(
    next: ApprovalDecision,
    previous: ApprovalDecision | undefined,
  ): void {
    if (this.all().some((d) => d._id !== previous?._id && d.requestId === next.requestId)) {
      throw new DuplicateKeyError('approval_decisions', { requestId: 1 });
    }
  }
  async findByRequestId(requestId: EntityId): Promise<ApprovalDecision | null> {
    toStorage(entityId, requestId);
    return (
      this.where((d) => d.requestId === requestId.toLowerCase(), { limit: 1 }).items[0] ?? null
    );
  }
}

export class InMemoryMessagesRepository
  extends InMemoryRepository<
    typeof MessageInputSchema,
    typeof MessageSchema,
    typeof MessagePatchSchema
  >
  implements MessagesRepository
{
  constructor() {
    super({
      input: MessageInputSchema,
      doc: MessageSchema,
      patch: MessagePatchSchema,
      setOnce: MESSAGE_SET_ONCE_FIELDS,
    });
  }
  /** Same rules as the unique indexes on idempotencyKey and rfcMessageIdGenerated. */
  protected override beforeWrite(next: Message, previous: Message | undefined): void {
    const others = this.all().filter((d) => d._id !== (previous?._id ?? next._id));
    if (others.some((d) => d.idempotencyKey === next.idempotencyKey)) {
      throw new DuplicateKeyError('messages', { idempotencyKey: 1 });
    }
    const mid = next.rfcMessageIdGenerated;
    if (mid !== undefined && others.some((d) => d.rfcMessageIdGenerated === mid)) {
      throw new DuplicateKeyError('messages', { rfcMessageIdGenerated: 1 });
    }
  }
  async findByStatus(status: MessageStatus, options?: FindManyOptions): Promise<Page<Message>> {
    const valid = MessageInputSchema.shape.status.parse(status);
    return this.where((d) => d.status === valid, options);
  }
  async findClaimedForGmail(options?: FindManyOptions): Promise<Page<Message>> {
    return this.where((d) => d.rfcMessageIdGenerated !== undefined, options);
  }
  async findByIdempotencyKey(key: string): Promise<Message | null> {
    z.string().min(1).parse(key);
    return this.where((d) => d.idempotencyKey === key, { limit: 1 }).items[0] ?? null;
  }
  async findByEventId(eventId: EntityId, options?: FindManyOptions): Promise<Page<Message>> {
    toStorage(entityId, eventId);
    return this.where((d) => d.eventId === eventId.toLowerCase(), options);
  }
  async findBySpeakerAndStatus(
    speakerId: EntityId,
    status: MessageStatus,
    options?: FindManyOptions,
  ): Promise<Page<Message>> {
    toStorage(entityId, speakerId);
    const valid = MessageInputSchema.shape.status.parse(status);
    return this.where(
      (d) => d.speakerId === speakerId.toLowerCase() && d.status === valid,
      options,
    );
  }
}

// ---- the inbox (M4a) ----------------------------------------------------------------------------

import {
  CURSOR_KEYS,
  AdmittedThreadInputSchema,
  AdmittedThreadPatchSchema,
  AdmittedThreadSchema,
  CandidateThreadInputSchema,
  CandidateThreadPatchSchema,
  CandidateThreadSchema,
  ContactInputSchema,
  ContactPatchSchema,
  ContactSchema,
  ExcludedThreadInputSchema,
  ExcludedThreadPatchSchema,
  ExcludedThreadSchema,
  InboundMessageInputSchema,
  InboundMessagePatchSchema,
  InboundMessageViewSchema,
  InboxCursorInputSchema,
  InboxCursorPatchSchema,
  InboxCursorSchema,
  type AdmittedThread,
  type CandidateThread,
  type Contact,
  type ExcludedThread,
  type InboundMessage,
  type InboundMessageInput,
  type InboundMessagePatch,
  type InboxCursor,
} from '../../src/domain/inbox.schema.js';
import type {
  AdmittedThreadsRepository,
  CandidateThreadsRepository,
  ContactsRepository,
  ExcludedThreadsRepository,
  InboundMessagesRepository,
  InboxCursorRepository,
} from '../../src/inbox/repositories.js';
import { LINKED_LIMIT } from '../../src/inbox/repositories.js';

/**
 * Fixture setup in tests is not a record write anyone made: a fake built with this declares such writes as the test's
 * seed. Production code that declares its own writes (a note's Write, the planner) still overrides it. A fake built
 * without it refuses an undeclared write exactly as the Mongo repository does.
 */
export const FIXTURE_WRITES: WriteDeclaration = {
  via: 'seed',
  source: { kind: 'seed', file: 'test fixture' },
};

const orFixture = <T>(fixture: WriteDeclaration | undefined, fn: () => Promise<T>): Promise<T> =>
  fixture && !currentDeclaration() ? declareWrite(fixture, fn) : fn();

const unique = (table: string, key: Record<string, 1>): never => {
  throw new DuplicateKeyError(table, key);
};

export class InMemoryAdmittedThreadsRepository
  extends InMemoryRepository<
    typeof AdmittedThreadInputSchema,
    typeof AdmittedThreadSchema,
    typeof AdmittedThreadPatchSchema
  >
  implements AdmittedThreadsRepository
{
  constructor() {
    super({
      input: AdmittedThreadInputSchema,
      doc: AdmittedThreadSchema,
      patch: AdmittedThreadPatchSchema,
    });
  }
  protected override beforeWrite(next: AdmittedThread, previous: AdmittedThread | undefined): void {
    if (this.all().some((d) => d._id !== previous?._id && d.threadId === next.threadId))
      unique('admitted_threads', { threadId: 1 });
  }
  async findByThreadId(threadId: string) {
    return this.where((d) => d.threadId === threadId, { limit: 1 }).items[0] ?? null;
  }
  async findRecent(limit: number) {
    return this.where(() => true, { limit, sort: 'desc' }).items;
  }
}

export class InMemoryExcludedThreadsRepository
  extends InMemoryRepository<
    typeof ExcludedThreadInputSchema,
    typeof ExcludedThreadSchema,
    typeof ExcludedThreadPatchSchema
  >
  implements ExcludedThreadsRepository
{
  constructor() {
    super({
      input: ExcludedThreadInputSchema,
      doc: ExcludedThreadSchema,
      patch: ExcludedThreadPatchSchema,
    });
  }
  protected override beforeWrite(next: ExcludedThread, previous: ExcludedThread | undefined): void {
    if (this.all().some((d) => d._id !== previous?._id && d.threadId === next.threadId))
      unique('excluded_threads', { threadId: 1 });
  }
  async findByThreadId(threadId: string) {
    return this.where((d) => d.threadId === threadId, { limit: 1 }).items[0] ?? null;
  }
}

export class InMemoryCandidateThreadsRepository
  extends InMemoryRepository<
    typeof CandidateThreadInputSchema,
    typeof CandidateThreadSchema,
    typeof CandidateThreadPatchSchema
  >
  implements CandidateThreadsRepository
{
  constructor() {
    super({
      input: CandidateThreadInputSchema,
      doc: CandidateThreadSchema,
      patch: CandidateThreadPatchSchema,
    });
  }
  protected override beforeWrite(
    next: CandidateThread,
    previous: CandidateThread | undefined,
  ): void {
    if (this.all().some((d) => d._id !== previous?._id && d.threadId === next.threadId))
      unique('candidate_threads', { threadId: 1 });
  }
  async findByThreadId(threadId: string) {
    return this.where((d) => d.threadId === threadId, { limit: 1 }).items[0] ?? null;
  }
  async findByState(state: CandidateThread['state'], options?: FindManyOptions) {
    const valid = CandidateThreadInputSchema.shape.state.parse(state);
    return this.where((d) => d.state === valid, options);
  }
}

export class InMemoryContactsRepository
  extends InMemoryRepository<
    typeof ContactInputSchema,
    typeof ContactSchema,
    typeof ContactPatchSchema
  >
  implements ContactsRepository
{
  constructor() {
    super({ input: ContactInputSchema, doc: ContactSchema, patch: ContactPatchSchema });
  }
  protected override beforeWrite(next: Contact, previous: Contact | undefined): void {
    if (this.all().some((d) => d._id !== previous?._id && d.address === next.address))
      unique('contacts', { address: 1 });
  }
  async findByAddress(address: string) {
    const normalised = ContactInputSchema.shape.address.safeParse(address.trim());
    if (!normalised.success) return null;
    return this.where((d) => d.address === normalised.data, { limit: 1 }).items[0] ?? null;
  }
}

export class InMemoryInboxCursorRepository
  extends InMemoryRepository<
    typeof InboxCursorInputSchema,
    typeof InboxCursorSchema,
    typeof InboxCursorPatchSchema
  >
  implements InboxCursorRepository
{
  constructor() {
    super({ input: InboxCursorInputSchema, doc: InboxCursorSchema, patch: InboxCursorPatchSchema });
  }
  protected override beforeWrite(next: InboxCursor, previous: InboxCursor | undefined): void {
    if (this.all().some((d) => d._id !== previous?._id && d.key === (next.key as string)))
      unique('inbox_cursor', { key: 1 });
  }
  async get(transport: MailTransportName) {
    return this.where((d) => d.key === CURSOR_KEYS[transport], { limit: 1 }).items[0] ?? null;
  }
}

/**
 * Same contract as the Mongo one: a unique gmailId, and no read returns the body. The bodies are kept
 * in a separate map that only getRawBody touches, so a leak through a view is impossible here too.
 */
export class InMemoryInboundMessagesRepository implements InboundMessagesRepository {
  private readonly docs = new Map<string, InboundMessage>();
  async newestReceivedAt(now: Date): Promise<string | null> {
    return (
      [...this.docs.values()]
        .map((m) => m.receivedAt)
        .filter((at) => Date.parse(at) <= now.getTime())
        .sort()
        .at(-1) ?? null
    );
  }
  private readonly bodies = new Map<string, string>();
  /** The stored `bodyFull` (uncut original), as a test lever: no repository read returns it. */
  readonly fullBodies = new Map<string, string>();
  /** For tests: how many times each body was read through getRawBody. */
  readonly rawBodyReads: string[] = [];

  async insert(input: InboundMessageInput): Promise<{ message: InboundMessage; created: boolean }> {
    toStorage(InboundMessageInputSchema, input);
    const existing = await this.findByGmailId(input.gmailId);
    if (existing) return { message: existing, created: false };
    const now = new Date().toISOString();
    const { bodyText, bodyFull, ...rest } = input;
    const view = fromStorage(
      InboundMessageViewSchema,
      toStorage(InboundMessageViewSchema, {
        ...rest,
        _id: newEntityId(),
        version: 1,
        createdAt: now,
        updatedAt: now,
      }),
    );
    if (!view.success) throw view.error;
    this.docs.set(view.data._id, view.data);
    this.bodies.set(view.data._id, bodyText);
    if (bodyFull !== undefined) this.fullBodies.set(view.data._id, bodyFull);
    return { message: structuredClone(view.data), created: true };
  }
  /** Test lever: a message stored before the structure fields existed. */
  clearStructure(id: EntityId): void {
    const d = this.docs.get(id.toLowerCase());
    if (!d) return;
    delete d.listUnsubscribe;
    delete d.hasCalendarPart;
    delete d.structureCheckedAt;
  }
  async repairBody(
    id: EntityId,
    f: {
      bodyText: string;
      bodyRedacted: string;
      bodySnippet: string;
      bodyTruncated: boolean;
      bodyFull?: string;
    },
  ): Promise<boolean> {
    const d = isEntityId(id) ? this.docs.get(id.toLowerCase()) : undefined;
    if (!d) return false;
    InboundMessageInputSchema.shape.bodyText.parse(f.bodyText);
    if (f.bodyFull !== undefined && !this.fullBodies.has(d._id))
      this.fullBodies.set(d._id, f.bodyFull);
    d.bodyRedacted = f.bodyRedacted;
    d.bodySnippet = f.bodySnippet;
    d.bodyTruncated = f.bodyTruncated;
    d.version += 1;
    this.bodies.set(d._id, f.bodyText);
    return true;
  }
  /** Test lever: data written before the bodyText guard existed (the guard would refuse it today). */
  legacyBody(id: EntityId, bodyText: string): void {
    this.bodies.set(id.toLowerCase(), bodyText);
  }
  /** Test lever: a message whose redacted body is missing altogether (older or damaged data). */
  clearRedacted(id: EntityId): void {
    const d = this.docs.get(id.toLowerCase());
    if (d) delete (d as { bodyRedacted?: string }).bodyRedacted;
  }
  /** Test lever: the stored verdict is the model's, with this intent (what a pre-rules run left behind). */
  forceIntent(gmailId: string, intent: string): void {
    const d = [...this.docs.values()].find((x) => x.gmailId === gmailId);
    if (!d?.triage) return;
    d.triage = {
      ...d.triage,
      intent: intent as never,
      model: 'ollama:stub-triage',
      decidedBy: 'model',
    };
  }
  async findById(id: EntityId) {
    const d = isEntityId(id) ? this.docs.get(id.toLowerCase()) : undefined;
    return d ? structuredClone(d) : null;
  }
  async findByGmailId(gmailId: string) {
    const d = [...this.docs.values()].find((x) => x.gmailId === gmailId);
    return d ? structuredClone(d) : null;
  }
  async knownGmailIds(ids: readonly string[]) {
    const have = new Set([...this.docs.values()].map((d) => d.gmailId));
    return new Set(ids.filter((i) => have.has(i)));
  }
  private sorted(): InboundMessage[] {
    return [...this.docs.values()].sort((a, b) => (a._id < b._id ? -1 : 1));
  }
  async findByThreadId(threadId: string) {
    return structuredClone(this.sorted().filter((d) => d.threadId === threadId));
  }
  async findLinkedTo(speakerId: EntityId, eventId: EntityId) {
    const s = speakerId.toLowerCase();
    const e = eventId.toLowerCase();
    return structuredClone(
      this.sorted()
        .filter((d) => d.linkedSpeakerId === s && d.linkedEventId === e)
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || (a._id < b._id ? 1 : -1))
        .slice(0, LINKED_LIMIT),
    );
  }
  async findLinkedToEvent(eventId: EntityId, limit: number) {
    const e = eventId.toLowerCase();
    return structuredClone(
      this.sorted()
        .filter((d) => d.linkedEventId === e)
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || (a._id < b._id ? 1 : -1))
        .slice(0, limit),
    );
  }
  async findByTriageState(state: 'pending' | 'failed', limit: number) {
    return structuredClone(
      this.sorted()
        .filter((d) => d.triageState === state)
        .slice(0, limit),
    );
  }
  async findRecent(limit: number) {
    return structuredClone(this.sorted().slice(-limit));
  }
  async update(id: EntityId, patch: InboundMessagePatch) {
    const current = isEntityId(id) ? this.docs.get(id.toLowerCase()) : undefined;
    if (!current) return null;
    toStorage(InboundMessagePatchSchema, patch); // validated like the Mongo one
    const next = {
      ...current,
      ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
    };
    const checked = fromStorage(
      InboundMessageViewSchema,
      toStorage(InboundMessageViewSchema, next),
    );
    if (!checked.success) throw checked.error;
    this.docs.set(current._id, checked.data);
    return structuredClone(checked.data);
  }
  async getRawBody(id: EntityId) {
    this.rawBodyReads.push(id);
    return this.bodies.get(id.toLowerCase()) ?? null;
  }
  async count() {
    return this.docs.size;
  }
}

export class InMemoryTelegramNotesRepository
  extends InMemoryRepository<
    typeof TelegramNoteInputSchema,
    typeof TelegramNoteSchema,
    typeof TelegramNotePatchSchema
  >
  implements TelegramNotesRepository
{
  constructor() {
    super({
      input: TelegramNoteInputSchema,
      doc: TelegramNoteSchema,
      patch: TelegramNotePatchSchema,
    });
  }
  protected override beforeWrite(next: TelegramNote, previous: TelegramNote | undefined): void {
    if (this.all().some((d) => d._id !== previous?._id && d.updateId === next.updateId))
      unique('telegram_notes', { updateId: 1 });
  }
  async findByUpdateId(updateId: number) {
    return this.where((d) => d.updateId === updateId, { limit: 1 }).items[0] ?? null;
  }
  async awaitingTitle() {
    return (
      this.where((d) => d.state === 'awaiting_title', { limit: 1, sort: 'desc' }).items[0] ?? null
    );
  }
}

export class InMemoryTelegramCursorRepository
  extends InMemoryRepository<
    typeof TelegramCursorInputSchema,
    typeof TelegramCursorSchema,
    typeof TelegramCursorPatchSchema
  >
  implements TelegramCursorStore
{
  constructor() {
    super({
      input: TelegramCursorInputSchema,
      doc: TelegramCursorSchema,
      patch: TelegramCursorPatchSchema,
    });
  }
  async get(): Promise<TelegramCursor | null> {
    return this.where(() => true, { limit: 1 }).items[0] ?? null;
  }
  async firstPhotoHint(at: Date): Promise<boolean> {
    const c = await this.get();
    if (c?.photoHintAt) return false;
    if (!c) {
      await this.insert({
        key: 'telegram',
        offset: 0,
        lastPolledAt: at.toISOString(),
        photoHintAt: at.toISOString(),
      });
      return true;
    }
    await this.updateWithRetry(c._id, () => ({ photoHintAt: at.toISOString() }));
    return true;
  }
  async advance(offset: number, at: Date): Promise<void> {
    const c = await this.get();
    if (!c) {
      await this.insert({ key: 'telegram', offset, lastPolledAt: at.toISOString() });
      return;
    }
    await this.updateWithRetry(c._id, (x) => ({
      offset: Math.max(x.offset, offset),
      lastPolledAt: at.toISOString(),
    }));
  }
}

export class InMemoryProposalsRepository
  extends InMemoryRepository<
    typeof ProposalInputSchema,
    typeof ProposalSchema,
    typeof ProposalPatchSchema
  >
  implements ProposalsRepository
{
  constructor() {
    super({ input: ProposalInputSchema, doc: ProposalSchema, patch: ProposalPatchSchema });
  }
  protected override beforeWrite(next: Proposal, previous: Proposal | undefined): void {
    const o = next.origin;
    const same = (d: Proposal): boolean =>
      d._id !== previous?._id &&
      ((o.surface === 'telegram' &&
        d.origin.surface === 'telegram' &&
        d.origin.updateId === o.updateId) ||
        (o.surface === 'web' && d.origin.surface === 'web' && d.origin.clientId === o.clientId) ||
        (o.surface === 'migrated' &&
          d.origin.surface === 'migrated' &&
          d.origin.noteId === o.noteId));
    if (this.all().some(same)) unique('proposals', { origin: 1 });
  }
  async findByTelegramUpdate(updateId: number): Promise<Proposal | null> {
    return (
      this.where((d) => d.origin.surface === 'telegram' && d.origin.updateId === updateId, {
        limit: 1,
      }).items[0] ?? null
    );
  }
  async findByClientId(clientId: string): Promise<Proposal | null> {
    return (
      this.where((d) => d.origin.surface === 'web' && d.origin.clientId === clientId, { limit: 1 })
        .items[0] ?? null
    );
  }
  async changedSince(since: string): Promise<Proposal[]> {
    return this.where((d) => d.updatedAt >= since, { limit: 1000 }).items;
  }
  async open(): Promise<Proposal[]> {
    return this.where(
      (d) => ['reading', 'pending', 'awaiting_title', 'writing'].includes(d.state),
      {
        limit: 1000,
      },
    ).items;
  }
  async list(): Promise<Proposal[]> {
    return this.where(() => true, { limit: 1000 }).items;
  }
}

export class InMemoryTelegramMessagesRepository
  extends InMemoryRepository<
    typeof TelegramMessageInputSchema,
    typeof TelegramMessageSchema,
    typeof TelegramMessagePatchSchema
  >
  implements TelegramMessagesStore
{
  constructor() {
    super({
      input: TelegramMessageInputSchema,
      doc: TelegramMessageSchema,
      patch: TelegramMessagePatchSchema,
    });
  }
  async forProposal(proposalId: string): Promise<TelegramMessage | null> {
    return this.where((d) => d.proposalId === proposalId, { limit: 1 }).items[0] ?? null;
  }
  async byMessageId(messageId: number): Promise<TelegramMessage | null> {
    return this.where((d) => d.messageId === messageId, { limit: 1 }).items[0] ?? null;
  }
  async newest(): Promise<TelegramMessage | null> {
    return [...this.all()].sort((a, b) => b.messageId - a.messageId)[0] ?? null;
  }
  async shown(proposalId: string, messageId: number, version: number): Promise<void> {
    const row = await this.forProposal(proposalId);
    if (!row) {
      await this.insert({ proposalId, messageId, renderedVersion: version });
      return;
    }
    await this.updateWithRetry(row._id, () => ({ messageId, renderedVersion: version }));
  }
}

// ---- M9: mail facts ----------------------------------------------------------------------------------------

import {
  MailFactInputSchema,
  MailFactPatchSchema,
  MailFactSchema,
  type MailFact,
  type MailFactState,
} from '../../src/domain/mail.schema.js';
import type { MailFactsRepository } from '../../src/intake/mail/facts.repository.js';

export class InMemoryMailFactsRepository
  extends InMemoryRepository<
    typeof MailFactInputSchema,
    typeof MailFactSchema,
    typeof MailFactPatchSchema
  >
  implements MailFactsRepository
{
  constructor() {
    super({ input: MailFactInputSchema, doc: MailFactSchema, patch: MailFactPatchSchema });
  }
  protected override beforeWrite(next: MailFact, previous: MailFact | undefined): void {
    const same = (d: MailFact): boolean =>
      d._id !== previous?._id &&
      d._id !== next._id &&
      d.eventId === next.eventId &&
      d.field === next.field &&
      (d.subjectId ?? '') === (next.subjectId ?? '') &&
      d.value === next.value;
    if (this.all().some(same))
      unique('mail_facts', { eventId: 1, field: 1, subjectId: 1, value: 1 });
  }
  async forEvent(eventId: string): Promise<MailFact[]> {
    return this.where((d) => d.eventId === eventId.toLowerCase(), { limit: 1000 }).items;
  }
  async inStates(states: readonly MailFactState[]): Promise<MailFact[]> {
    return this.where((d) => states.includes(d.state), { limit: 1000 }).items;
  }
}
