import { Logger } from '@nestjs/common';
import { type Collection, type Db, type IndexDescription, MongoServerError } from 'mongodb';

export const COLLECTIONS = {
  events: 'events',
  speakers: 'speakers',
  organisations: 'organisations',
  tasks: 'tasks',
  messages: 'messages',
  inboundMessages: 'inbound_messages',
  admittedThreads: 'admitted_threads',
  excludedThreads: 'excluded_threads',
  candidateThreads: 'candidate_threads',
  contacts: 'contacts',
  inboxCursor: 'inbox_cursor',
  telegramNotes: 'telegram_notes',
  telegramCursor: 'telegram_cursor',
  /** M7: the bot's own record of which message shows which proposal. */
  telegramMessages: 'telegram_messages',
  /** M7: the provenance ledger, append-only. */
  recordChanges: 'record_changes',
  /** M7: the proposal queue (notes, receipts; later mail), shared by Telegram and the page. */
  proposals: 'proposals',
  /** M7: small settings of the intake that outlive a process (the photo hint shown once). */
  intakeSettings: 'intake_settings',
  /** M9: facts read from linked mail, one per (event, field, subject, value); declined ones stay declined. */
  mailFacts: 'mail_facts',
  approvalRequests: 'approval_requests',
  approvalDecisions: 'approval_decisions',
  // Operational data owned by the LangGraph MongoDB checkpointer (see src/graph).
  graphCheckpoints: 'graph_checkpoints',
  graphCheckpointWrites: 'graph_checkpoint_writes',
} as const;

export type CollectionName = (typeof COLLECTIONS)[keyof typeof COLLECTIONS];

/** Index definitions per collection. Names are explicit so ensureIndexes is idempotent. */
export const INDEXES: Record<CollectionName, IndexDescription[]> = {
  events: [
    { key: { date: 1 }, name: 'events_date' },
    { key: { phase: 1 }, name: 'events_phase' },
  ],
  speakers: [
    // Multikey and unique across speakers. An EMPTY array is indexed too (as one `undefined` key), which a plain
    // unique index would reject for the second speaker with no address: only documents with a string are indexed.
    {
      key: { emails: 1 },
      name: 'speakers_emails_unique',
      unique: true,
      partialFilterExpression: { emails: { $type: 'string' } },
    },
    { key: { handle: 1 }, name: 'speakers_handle_unique', unique: true, sparse: true },
    // The pipeline query: every speaker with an entry for an event (findByEventId). Multikey.
    { key: { 'perEvent.eventId': 1 }, name: 'speakers_perEvent_eventId' },
  ],
  organisations: [{ key: { kind: 1 }, name: 'organisations_kind' }],
  tasks: [
    { key: { status: 1, dueAt: 1 }, name: 'tasks_status_dueAt' },
    { key: { relatedEventId: 1 }, name: 'tasks_relatedEventId' },
    { key: { milestoneKey: 1 }, name: 'tasks_milestoneKey' },
    // M4c: one task per dedup key. Partial, like speakers_emails_unique: tasks without a key (planner, Speakers,
    // inbox) are untouched by it.
    {
      key: { idempotencyKey: 1 },
      name: 'tasks_idempotencyKey_unique',
      unique: true,
      partialFilterExpression: { idempotencyKey: { $type: 'string' } },
    },
  ],
  // A second draft for the same (eventId, speakerId, kind, round) is a no-op, not a duplicate.
  messages: [
    { key: { idempotencyKey: 1 }, name: 'messages_idempotencyKey_unique', unique: true },
    { key: { eventId: 1, speakerId: 1 }, name: 'messages_eventId_speakerId' },
    { key: { speakerId: 1, status: 1 }, name: 'messages_speakerId_status' },
    // M4b: one Message-ID belongs to one message. Only messages that have one are indexed.
    {
      key: { rfcMessageIdGenerated: 1 },
      name: 'messages_rfcMessageIdGenerated_unique',
      unique: true,
      partialFilterExpression: { rfcMessageIdGenerated: { $type: 'string' } },
    },
    { key: { status: 1 }, name: 'messages_status' },
  ],
  // The idempotency anchor: re-polling the same message is a no-op, not a duplicate.
  inbound_messages: [
    { key: { gmailId: 1 }, name: 'inbound_messages_gmailId_unique', unique: true },
    { key: { threadId: 1 }, name: 'inbound_messages_threadId' },
    { key: { linkedSpeakerId: 1, linkedEventId: 1 }, name: 'inbound_messages_linked' },
    { key: { triageState: 1 }, name: 'inbound_messages_triageState' },
  ],
  admitted_threads: [
    { key: { threadId: 1 }, name: 'admitted_threads_threadId_unique', unique: true },
  ],
  excluded_threads: [
    { key: { threadId: 1 }, name: 'excluded_threads_threadId_unique', unique: true },
  ],
  candidate_threads: [
    { key: { threadId: 1 }, name: 'candidate_threads_threadId_unique', unique: true },
    { key: { state: 1 }, name: 'candidate_threads_state' },
  ],
  contacts: [{ key: { address: 1 }, name: 'contacts_address_unique', unique: true }],
  inbox_cursor: [{ key: { key: 1 }, name: 'inbox_cursor_key_unique', unique: true }],
  // One note per Telegram update: catching up after a restart never stores a note twice.
  telegram_notes: [
    { key: { updateId: 1 }, name: 'telegram_notes_updateId_unique', unique: true },
    { key: { state: 1, receivedAt: 1 }, name: 'telegram_notes_state_receivedAt' },
  ],
  telegram_cursor: [{ key: { key: 1 }, name: 'telegram_cursor_key_unique', unique: true }],
  telegram_messages: [
    { key: { proposalId: 1 }, name: 'telegram_messages_proposalId_unique', unique: true },
    { key: { messageId: -1 }, name: 'telegram_messages_messageId' },
  ],
  // One ledger entry per (entity, version): a write is recorded once.
  record_changes: [
    {
      key: { entity: 1, entityId: 1, versionAfter: 1 },
      name: 'record_changes_entity_version_unique',
      unique: true,
    },
  ],
  // A Telegram update, or a page submission, is one proposal however often it arrives.
  proposals: [
    {
      key: { 'origin.updateId': 1 },
      name: 'proposals_origin_updateId_unique',
      unique: true,
      partialFilterExpression: { 'origin.updateId': { $exists: true } },
    },
    {
      key: { 'origin.clientId': 1 },
      name: 'proposals_origin_clientId_unique',
      unique: true,
      partialFilterExpression: { 'origin.clientId': { $exists: true } },
    },
    {
      key: { 'origin.noteId': 1 },
      name: 'proposals_origin_noteId_unique',
      unique: true,
      partialFilterExpression: { 'origin.noteId': { $exists: true } },
    },
    { key: { updatedAt: 1 }, name: 'proposals_updatedAt' },
    { key: { state: 1, createdAt: 1 }, name: 'proposals_state_createdAt' },
  ],
  intake_settings: [{ key: { key: 1 }, name: 'intake_settings_key_unique', unique: true }],
  // The same fact from two messages is one document: its key is the event, the field, the subject and the value.
  mail_facts: [
    {
      key: { eventId: 1, field: 1, subjectId: 1, value: 1 },
      name: 'mail_facts_key_unique',
      unique: true,
    },
    { key: { state: 1 }, name: 'mail_facts_state' },
  ],
  // At most one request per (thread, run, node): a re-run node can never create a second one.
  approval_requests: [
    {
      key: { threadId: 1, runId: 1, nodeName: 1 },
      name: 'approval_requests_thread_run_node_unique',
      unique: true,
    },
    { key: { status: 1, createdAt: 1 }, name: 'approval_requests_status_createdAt' },
  ],
  // Deciding a request twice is a bug: one decision per request, enforced by the database.
  approval_decisions: [
    { key: { requestId: 1 }, name: 'approval_decisions_requestId_unique', unique: true },
  ],
  // Same keys and names the saver's own setup() would create, declared here so startup stays the one
  // place indexes live. The TTL index acts only on documents that have `expire_at`: the retention
  // service stamps it when a thread COMPLETES, so a paused or failed thread is never expired.
  graph_checkpoints: [
    {
      key: { thread_id: 1, checkpoint_ns: 1, checkpoint_id: -1 },
      name: 'thread_ns_checkpoint_idx',
    },
    { key: { expire_at: 1 }, name: 'graph_checkpoints_expire_at', expireAfterSeconds: 0 },
  ],
  graph_checkpoint_writes: [
    {
      key: { thread_id: 1, checkpoint_ns: 1, checkpoint_id: 1, task_id: 1, idx: 1 },
      name: 'thread_ns_checkpoint_task_idx',
    },
    { key: { expire_at: 1 }, name: 'graph_checkpoint_writes_expire_at', expireAfterSeconds: 0 },
  ],
};

const NAMESPACE_NOT_FOUND = 26;

/**
 * listIndexes fails with NamespaceNotFound when the collection does not exist yet (first start):
 * that, and only that, means "no indexes". Anything else (auth, network, ...) fails startup.
 */
async function existingIndexes(col: Collection): Promise<{ name?: string }[]> {
  try {
    return await col.indexes();
  } catch (err) {
    if (err instanceof MongoServerError && err.code === NAMESPACE_NOT_FOUND) return [];
    throw err;
  }
}

/**
 * Creates any missing indexes. Safe to run on every start: createIndexes is a no-op for an
 * index that already exists with the same definition. Returns the names it ensured.
 */
export async function ensureIndexes(db: Db, logger: Logger): Promise<string[]> {
  const perCollection = await Promise.all(
    Object.entries(INDEXES).map(async ([collection, indexes]) => {
      const col = db.collection(collection);
      const existing = new Set((await existingIndexes(col)).map((i) => i.name));
      const names = await col.createIndexes(indexes);
      for (const name of names) {
        if (!existing.has(name)) logger.log(`created index ${collection}.${name}`);
      }
      return names.map((name) => `${collection}.${name}`);
    }),
  );
  const ensured = perCollection.flat();
  logger.log(`indexes ensured (${String(ensured.length)})`);
  return ensured;
}
