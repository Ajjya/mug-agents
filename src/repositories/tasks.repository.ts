import { Inject, Injectable } from '@nestjs/common';
import type { Db } from 'mongodb';
import { type EntityId, entityId, isoDate, nonEmpty, toStorage } from '../domain/common.js';
import {
  TaskInputSchema,
  TaskStatusSchema,
  TaskPatchSchema,
  TaskSchema,
  type Task,
  type TaskInput,
  type TaskPatch,
  type TaskStatus,
} from '../domain/task.schema.js';
import { COLLECTIONS } from '../mongo/indexes.js';
import { MONGO_DB } from '../mongo/tokens.js';
import {
  BaseRepository,
  type FindManyOptions,
  type Page,
  type Repository,
} from './base.repository.js';

export const TASKS_REPOSITORY = Symbol('TASKS_REPOSITORY');

/** What callers (and agent tools) depend on; swap in an in-memory fake in tests. */
export interface TasksRepository extends Repository<TaskInput, Task, TaskPatch> {
  findByStatus(status: TaskStatus, options?: FindManyOptions): Promise<Page<Task>>;
  /** Tasks of any status with `dueAt < iso`. Tasks without a `dueAt` never match. */
  findDueBefore(iso: string, options?: FindManyOptions): Promise<Page<Task>>;
  /** Tasks linked to an event (`relatedEventId`), any status. */
  findByEventId(eventId: EntityId, options?: FindManyOptions): Promise<Page<Task>>;
  /** Every task with this `milestoneKey`, any status, oldest first. */
  findByMilestoneKey(key: string): Promise<Task[]>;
  /** The one task with this dedup key (M4c), any status. The key is unique where present. */
  findByIdempotencyKey(key: string): Promise<Task | null>;
}

@Injectable()
export class MongoTasksRepository
  extends BaseRepository<typeof TaskInputSchema, typeof TaskSchema, typeof TaskPatchSchema>
  implements TasksRepository
{
  constructor(@Inject(MONGO_DB) db: Db) {
    super(db.collection(COLLECTIONS.tasks), {
      input: TaskInputSchema,
      doc: TaskSchema,
      patch: TaskPatchSchema,
    });
  }

  async findByStatus(status: TaskStatus, options?: FindManyOptions): Promise<Page<Task>> {
    return await this.findWhere({ status: TaskStatusSchema.parse(status) }, options);
  }

  async findDueBefore(iso: string, options?: FindManyOptions): Promise<Page<Task>> {
    return await this.findWhere({ dueAt: { $lt: toStorage(isoDate, iso) } }, options);
  }

  async findByEventId(eventId: EntityId, options?: FindManyOptions): Promise<Page<Task>> {
    return await this.findWhere({ relatedEventId: toStorage(entityId, eventId) }, options);
  }

  async findByMilestoneKey(key: string): Promise<Task[]> {
    const filter = { milestoneKey: nonEmpty.parse(key) };
    const out: Task[] = [];
    let after: string | undefined;
    do {
      const page = await this.findWhere(filter, { limit: 200, ...(after ? { after } : {}) });
      out.push(...page.items);
      after = page.nextCursor;
    } while (after);
    return out;
  }

  async findByIdempotencyKey(key: string): Promise<Task | null> {
    const page = await this.findWhere({ idempotencyKey: nonEmpty.parse(key) }, { limit: 1 });
    return page.items[0] ?? null;
  }
}
