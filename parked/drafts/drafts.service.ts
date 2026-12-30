import { requireAutonomy } from '../../src/approvals/autonomy.js';
import type { EntityId } from '../../src/domain/common.js';
import type { Message } from '../../src/domain/message.schema.js';
import type { Speaker } from '../../src/domain/speaker.schema.js';
import type {
  ContactsRepository,
  InboundMessagesRepository,
} from '../../src/inbox/repositories.js';
import { DuplicateKeyError, VersionConflictError } from '../../src/repositories/base.repository.js';
import type { MessagesRepository } from '../../src/repositories/messages.repository.js';
import type { SpeakersRepository } from '../../src/repositories/speakers.repository.js';
import type { TasksRepository } from '../../src/repositories/tasks.repository.js';
import {
  APPEND_TIMEOUT_MS,
  type DraftLocation,
  type DraftsReader,
  type DraftsWriter,
} from './drafts-imap.js';
import { eligibility, recipientRefusal } from './eligibility.js';
import { buildMime, type MailAddress } from './mime.js';
import {
  pickReplySource,
  quoteOriginal,
  replyHeaders,
  standaloneHeaders,
  type ReplySource,
  type ThreadHeaders,
} from './threading.js';

/**
 * M4b: the Speakers agent's drafts, put into Gmail as drafts. Transport only: no model is called, and the
 * subject and body are the stored ones, verbatim. Nothing here can send: the one mailbox write is an
 * APPEND to the Drafts folder (see drafts-imap.ts), and nothing in Gmail is ever deleted or replaced.
 *
 * Idempotency, in two layers:
 *  - a CLAIM before the APPEND: the generated Message-ID is written to the message with the version the
 *    push read, so of two concurrent pushes of one message exactly one claims it (the other gets a version
 *    conflict and appends nothing); the unique index on `rfcMessageIdGenerated` guarantees no Message-ID
 *    is ever held by two messages;
 *  - a message that carries a Message-ID is never appended under another, and one whose APPEND the server
 *    confirmed (`appendedAt`) is never appended again, whatever Gmail now holds.
 */

/**
 * A claim older than this with no confirmation is treated as abandoned (a crash, or a failed APPEND, between claim
 * and confirmation), and settled: looked up in Gmail by its Message-ID, and appended again only if not there.
 *
 * It must outlive any APPEND that could still be running, or a second push would re-append while the first is
 * still in flight. The writer guarantees that bound: an APPEND that has not answered by APPEND_TIMEOUT_MS has its
 * connection closed, so it cannot complete later. Five times that leaves the server time to finish (or drop)
 * whatever it had received before the close, before anyone looks.
 */
export const STALE_CLAIM_MS = 5 * APPEND_TIMEOUT_MS;

export interface DraftsDeps {
  messages: MessagesRepository;
  speakers: Pick<SpeakersRepository, 'findById'>;
  inbound: Pick<InboundMessagesRepository, 'findLinkedTo' | 'findById' | 'getRawBody'>;
  /** The outbound allow-list: every recipient is checked against it (or the speaker's own addresses). */
  contacts: Pick<ContactsRepository, 'findByAddress'>;
  /** A refused recipient becomes a task for a person, not a draft. */
  tasks: Pick<TasksRepository, 'findByEventId' | 'insert'>;
  /** Built on first use, so `pending` and `show` need no credentials. */
  writer: () => DraftsWriter;
  reader: () => DraftsReader;
  /** The organiser's own address: the From of every draft. */
  from: MailAddress;
  /** EVENT_TIME_ZONE: for the "On <date>, <name> wrote:" line. */
  timeZone: string;
  now?: () => Date;
  /** Ids and counts only: never a subject, an address or any text. */
  log?: (message: string, fields?: Record<string, string | number>) => void;
}

export interface Prepared {
  message: Message;
  to: MailAddress[];
  subject: string;
  messageId: string;
  /** The inbound message it replies to, when it is a reply. */
  replyTo?: ReplySource;
  mime: string;
}

export interface NotEligible {
  message: Message;
  why: string;
}

/** Eligible, but addressed (by the speaker's record or an inbound header) somewhere the checks refuse. */
export interface RefusedRecipient {
  message: Message;
  address: string;
  why: string;
}

export interface PendingReport {
  eligible: Message[];
  /** Also listed in notEligible, with why: a push turns each into a task, never a draft. */
  refused: RefusedRecipient[];
  notEligible: NotEligible[];
}

export type PushOutcome =
  | { messageId: EntityId; result: 'would_append'; prepared: Prepared }
  | { messageId: EntityId; result: 'appended'; uid?: number }
  | { messageId: EntityId; result: 'found_in_gmail'; uid: number }
  | { messageId: EntityId; result: 'lost_race' }
  /**
   * The claim hit the unique index: a DIFFERENT message already holds this Message-ID. Not a race (that is a
   * version conflict): the Message-ID is derived from the message's own id, so another message carrying it was
   * written by hand or by a bug. Nothing is appended; a person has to find the other message.
   */
  | { messageId: EntityId; result: 'message_id_taken'; rfcMessageId: string }
  | {
      messageId: EntityId;
      result: 'recipient_refused';
      address: string;
      why: string;
      /** The task naming the message and the address; absent on a dry run, which writes nothing. */
      taskId?: EntityId;
    }
  | { messageId: EntityId; result: 'claimed_elsewhere'; claimedAt: string }
  | { messageId: EntityId; result: 'failed'; error: string };

export interface PushReport {
  outcomes: PushOutcome[];
  /** Eligible messages left for a later run by --limit. */
  remaining: number;
}

export type StatusRow = {
  message: Message;
  /** The message is still what should be sent (status draft or approved). */
  current: boolean;
  /** The APPEND was confirmed. False: claimed, never confirmed. */
  confirmed: boolean;
  gmail: DraftLocation;
};

export class DraftNotFoundError extends Error {
  constructor(id: string) {
    super(`No message with id ${id}`);
    this.name = 'DraftNotFoundError';
  }
}

export class RecipientRefusedError extends Error {
  constructor(
    id: string,
    public readonly address: string,
    public readonly why: string,
  ) {
    super(`Message ${id} is not put in Gmail: recipient ${address} refused: ${why}`);
    this.name = 'RecipientRefusedError';
  }
}

/** The natural key of the task a refused recipient creates: one per message and address. */
export const refusedRecipientKey = (messageId: EntityId, address: string): string =>
  `drafts:recipient-refused:${messageId.toLowerCase()}:${address.trim().toLowerCase()}`;

export class NotEligibleError extends Error {
  constructor(
    id: string,
    public readonly why: string,
  ) {
    super(`Message ${id} is not eligible for a Gmail draft: ${why}`);
    this.name = 'NotEligibleError';
  }
}

const PAGE = 200;

/** The Message-ID a message's draft gets: derived from its id, so it is the same on every run. */
export function generatedMessageId(messageId: EntityId, from: MailAddress): string {
  const domain = from.address.split('@').at(-1) ?? 'localhost';
  return `<mug-agents.m4b.${messageId.toLowerCase()}@${domain}>`;
}

export class DraftsService {
  private writerInstance: DraftsWriter | undefined;
  private readerInstance: DraftsReader | undefined;

  constructor(private readonly deps: DraftsDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private log(message: string, fields?: Record<string, string | number>): void {
    this.deps.log?.(message, fields);
  }

  private async all<T>(
    find: (after?: EntityId) => Promise<{ items: T[]; nextCursor?: EntityId }>,
  ): Promise<T[]> {
    const out: T[] = [];
    let after: EntityId | undefined;
    do {
      const page = await find(after);
      out.push(...page.items);
      after = page.nextCursor;
    } while (after !== undefined);
    return out;
  }

  /** Every draft/approved message, oldest first. */
  private async live(): Promise<Message[]> {
    const opts = (after?: EntityId) => ({ limit: PAGE, ...(after ? { after } : {}) });
    const drafts = await this.all((a) => this.deps.messages.findByStatus('draft', opts(a)));
    const approved = await this.all((a) => this.deps.messages.findByStatus('approved', opts(a)));
    return [...drafts, ...approved].sort((a, b) => (a._id < b._id ? -1 : 1));
  }

  private async speakerOf(m: Message): Promise<Speaker | null> {
    return await this.deps.speakers.findById(m.speakerId);
  }

  /** Eligible (not yet claimed) and not eligible, with why. Claimed ones are `status`'s business. */
  async pending(): Promise<PendingReport> {
    const report: PendingReport = { eligible: [], refused: [], notEligible: [] };
    for (const m of await this.live()) {
      if (m.rfcMessageIdGenerated !== undefined) continue;
      const speaker = await this.speakerOf(m);
      const e = eligibility(m, speaker);
      if (!e.eligible || speaker === null) {
        report.notEligible.push({
          message: m,
          why: e.eligible ? 'the speaker no longer exists' : e.why,
        });
        continue;
      }
      const { to } = await this.recipients(m, e.to);
      const refusal = await this.refusal(to, speaker);
      if (refusal) {
        report.refused.push({ message: m, ...refusal });
        report.notEligible.push({
          message: m,
          why: `recipient ${refusal.address} refused: ${refusal.why}`,
        });
      } else report.eligible.push(m);
    }
    return report;
  }

  /** The exact MIME a push would append now (or, for a claimed message, under its stored Message-ID). */
  async show(id: EntityId): Promise<Prepared> {
    const m = await this.deps.messages.findById(id);
    if (!m) throw new DraftNotFoundError(id);
    return await this.prepare(m, this.now(), { allowClaimed: true });
  }

  private async prepare(
    m: Message,
    date: Date,
    { allowClaimed }: { allowClaimed: boolean },
  ): Promise<Prepared> {
    const speaker = await this.speakerOf(m);
    const { rfcMessageIdGenerated: _claimed, ...unclaimed } = m;
    const check = eligibility(allowClaimed ? unclaimed : m, speaker);
    if (!check.eligible) throw new NotEligibleError(m._id, check.why);
    if (speaker === null) throw new NotEligibleError(m._id, 'the speaker no longer exists');
    const messageId = m.rfcMessageIdGenerated ?? generatedMessageId(m._id, this.deps.from);
    const { source, headers } = await this.recipients(m, check.to);
    const refusal = await this.refusal(headers.to, speaker);
    if (refusal) throw new RecipientRefusedError(m._id, refusal.address, refusal.why);
    let body = m.body;
    if (source) {
      const original = (await this.deps.inbound.getRawBody(source._id)) ?? '';
      body = `${m.body.replace(/\s+$/, '')}\n\n${quoteOriginal(source, original, this.deps.timeZone)}\n`;
    }
    const mime = buildMime({
      from: this.deps.from,
      to: headers.to,
      subject: headers.subject,
      messageId,
      date,
      inReplyTo: headers.inReplyTo,
      references: headers.references,
      body,
    });
    return {
      message: m,
      to: headers.to,
      subject: headers.subject,
      messageId,
      ...(source ? { replyTo: source } : {}),
      mime,
    };
  }

  /** Who the draft goes to: the speaker's address, or (a reply) the inbound message's Reply-To or From. */
  private async recipients(
    m: Message,
    own: MailAddress,
  ): Promise<{ source: ReplySource | undefined; headers: ThreadHeaders; to: MailAddress[] }> {
    const source = await this.replySourceFor(m);
    const headers = source ? replyHeaders(source) : standaloneHeaders(own, m.subject);
    return { source, headers, to: headers.to };
  }

  /** The first recipient the checks refuse (see recipientRefusal), or undefined when every one passes. */
  private async refusal(
    to: readonly MailAddress[],
    speaker: Speaker,
  ): Promise<{ address: string; why: string } | undefined> {
    if (to.length === 0) return { address: '(none)', why: 'the draft has no recipient' };
    for (const r of to) {
      const listed = (await this.deps.contacts.findByAddress(r.address)) !== null;
      const why = recipientRefusal(r.address, speaker, listed);
      if (why !== null) return { address: r.address, why };
    }
    return undefined;
  }

  /**
   * The task a refused recipient leaves for a person: it names the message and the address. One per message
   * and address (its natural key), so a push run every hour does not pile them up.
   */
  private async refusedTask(m: Message, address: string, why: string): Promise<EntityId> {
    const key = refusedRecipientKey(m._id, address);
    const tasks = await this.all((after) =>
      this.deps.tasks.findByEventId(m.eventId, { limit: PAGE, ...(after ? { after } : {}) }),
    );
    const existing = tasks.find((t) => t.milestoneKey === key);
    if (existing) return existing._id;
    const task = await this.deps.tasks.insert({
      title: `Draft ${m._id} was not put in Gmail: recipient ${address} refused`,
      notes:
        `The recipient ${why}. Nothing was written to Gmail. If ${address} is right, add it to the contacts ` +
        'allow-list (npm run inbox -- set-role) or to the speaker, then push again; otherwise write to the speaker yourself.',
      owner: 'organiser',
      status: 'open',
      source: 'agent',
      relatedEventId: m.eventId,
      relatedSpeakerId: m.speakerId,
      milestoneKey: key,
    });
    this.log('drafts: recipient refused, task created', { messageId: m._id, taskId: task._id });
    return task._id;
  }

  /** A claimed message keeps the reply target it was claimed with; otherwise it is chosen now. */
  private async replySourceFor(m: Message): Promise<ReplySource | undefined> {
    if (m.inReplyToMessageId !== undefined) {
      const stored = await this.deps.inbound.findById(m.inReplyToMessageId);
      return stored ?? undefined;
    }
    if (m.rfcMessageIdGenerated !== undefined) return undefined; // claimed as a message of our own
    const candidates = await this.deps.inbound.findLinkedTo(m.speakerId, m.eventId);
    return pickReplySource(m, candidates);
  }

  private writer(): DraftsWriter {
    return (this.writerInstance ??= this.deps.writer());
  }

  private reader(): DraftsReader {
    return (this.readerInstance ??= this.deps.reader());
  }

  async close(): Promise<void> {
    await Promise.all([this.writerInstance?.close(), this.readerInstance?.close()]);
    this.writerInstance = undefined;
    this.readerInstance = undefined;
  }

  /**
   * Dry run unless `write`. With `write`: claims, APPENDs, records, one message at a time, at most `limit`
   * messages. A transport failure stops the run (the next message would fail the same way).
   */
  async push({ limit, write }: { limit?: number; write: boolean }): Promise<PushReport> {
    const { eligible, refused } = await this.pending();
    const outcomes: PushOutcome[] = [];
    const max = limit ?? Number.POSITIVE_INFINITY;
    let handled = 0;
    // A refused recipient: no draft, ever. A write run leaves a task naming the message and the address.
    for (const r of refused) {
      outcomes.push({
        messageId: r.message._id,
        result: 'recipient_refused',
        address: r.address,
        why: r.why,
        ...(write ? { taskId: await this.refusedTask(r.message, r.address, r.why) } : {}),
      });
    }
    if (write) {
      // A Gmail draft of a message the Speakers agent wrote. Nothing is sent: `send_external_message` stays approve.
      requireAutonomy('draft_external_message');
      // First, claims that were never confirmed: settled before anything new is appended.
      for (const m of await this.unconfirmedClaims()) {
        if (handled >= max) break;
        const o = await this.settleClaim(m);
        if (o) {
          outcomes.push(o);
          handled++;
          if (o.result === 'failed') return { outcomes, remaining: eligible.length };
        }
      }
    }
    for (const m of eligible) {
      if (handled >= max) break;
      handled++;
      if (!write) {
        outcomes.push({
          messageId: m._id,
          result: 'would_append',
          prepared: await this.prepare(m, this.now(), { allowClaimed: false }),
        });
        continue;
      }
      const o = await this.appendOne(m);
      outcomes.push(o);
      if (o.result === 'failed') break;
    }
    const done = outcomes.filter((o) => eligible.some((m) => m._id === o.messageId)).length;
    return { outcomes, remaining: Math.max(0, eligible.length - done) };
  }

  private async appendOne(m: Message): Promise<PushOutcome> {
    const now = this.now();
    let prepared: Prepared;
    try {
      prepared = await this.prepare(m, now, { allowClaimed: false });
    } catch (err) {
      if (err instanceof RecipientRefusedError) return await this.refusedOutcome(m, err);
      return { messageId: m._id, result: 'failed', error: (err as Error).message };
    }
    // The claim: written with the version this push read. A concurrent push of the same message fails here.
    let claimed: Message | null;
    try {
      claimed = await this.deps.messages.updateById(
        m._id,
        {
          rfcMessageIdGenerated: prepared.messageId,
          appendClaimedAt: now.toISOString(),
          ...(prepared.replyTo ? { inReplyToMessageId: prepared.replyTo._id } : {}),
        },
        m.version,
      );
    } catch (err) {
      if (err instanceof VersionConflictError) {
        this.log('drafts: message claimed by another push, skipped', { messageId: m._id });
        return { messageId: m._id, result: 'lost_race' };
      }
      if (err instanceof DuplicateKeyError) {
        this.log('drafts: Message-ID already held by another message, nothing appended', {
          messageId: m._id,
        });
        return { messageId: m._id, result: 'message_id_taken', rfcMessageId: prepared.messageId };
      }
      throw err;
    }
    if (!claimed) return { messageId: m._id, result: 'failed', error: 'the message disappeared' };
    return await this.appendClaimed(claimed, prepared);
  }

  private async appendClaimed(m: Message, prepared: Prepared): Promise<PushOutcome> {
    let appended;
    try {
      appended = await this.writer().appendDraft(Buffer.from(prepared.mime, 'utf8'));
    } catch (err) {
      // Already sanitized by the client: no credential can be in this message.
      const error = err instanceof Error ? err.message : 'the APPEND failed';
      this.log('drafts: APPEND failed; the claim stays, a later push checks Gmail first', {
        messageId: m._id,
      });
      return { messageId: m._id, result: 'failed', error };
    }
    await this.deps.messages.updateWithRetry(m._id, () => ({
      appendedAt: this.now().toISOString(),
      ...(appended.uid !== undefined ? { gmailDraftUid: appended.uid } : {}),
      ...(appended.uidValidity !== undefined
        ? { gmailDraftUidValidity: appended.uidValidity }
        : {}),
    }));
    this.log('drafts: appended to Gmail Drafts', {
      messageId: m._id,
      uid: appended.uid ?? 0,
    });
    return {
      messageId: m._id,
      result: 'appended',
      ...(appended.uid !== undefined ? { uid: appended.uid } : {}),
    };
  }

  /** Claimed, never confirmed, any status. */
  private async unconfirmedClaims(): Promise<Message[]> {
    const claimed = await this.all((after) =>
      this.deps.messages.findClaimedForGmail({ limit: PAGE, ...(after ? { after } : {}) }),
    );
    return claimed.filter((m) => m.appendedAt === undefined);
  }

  /**
   * A claim with no confirmation: a push that crashed, or failed, between claim and confirmation. A fresh one
   * may still be in flight in another process and is left alone. A stale one is looked up in Gmail by its
   * Message-ID: found, it is recorded (no APPEND); not found and still current, it is appended again under
   * the SAME Message-ID, after the claim is renewed with a version check.
   */
  private async settleClaim(m: Message): Promise<PushOutcome | undefined> {
    const claimedAt = m.appendClaimedAt ?? m.updatedAt;
    if (this.now().getTime() - new Date(claimedAt).getTime() < STALE_CLAIM_MS) {
      return { messageId: m._id, result: 'claimed_elsewhere', claimedAt };
    }
    const messageId = m.rfcMessageIdGenerated;
    if (messageId === undefined) return undefined;
    let where: DraftLocation;
    try {
      where = await this.reader().locate({ messageId });
    } catch (err) {
      return { messageId: m._id, result: 'failed', error: (err as Error).message };
    }
    if (where.state !== 'missing') {
      await this.deps.messages.updateWithRetry(m._id, () => ({
        appendedAt: this.now().toISOString(),
        gmailDraftUid: where.uid,
      }));
      return { messageId: m._id, result: 'found_in_gmail', uid: where.uid };
    }
    if (m.status !== 'draft' && m.status !== 'approved') return undefined; // no longer to be sent
    let renewed: Message | null;
    try {
      renewed = await this.deps.messages.updateById(
        m._id,
        { appendClaimedAt: this.now().toISOString() },
        m.version,
      );
    } catch (err) {
      if (err instanceof VersionConflictError) return { messageId: m._id, result: 'lost_race' };
      throw err;
    }
    if (!renewed) return undefined;
    let prepared: Prepared;
    try {
      prepared = await this.prepare(renewed, this.now(), { allowClaimed: true });
    } catch (err) {
      if (err instanceof RecipientRefusedError) return await this.refusedOutcome(renewed, err);
      return { messageId: m._id, result: 'failed', error: (err as Error).message };
    }
    return await this.appendClaimed(renewed, prepared);
  }

  private async refusedOutcome(m: Message, err: RecipientRefusedError): Promise<PushOutcome> {
    return {
      messageId: m._id,
      result: 'recipient_refused',
      address: err.address,
      why: err.why,
      taskId: await this.refusedTask(m, err.address, err.why),
    };
  }

  /** Every claimed message, against Gmail's Drafts folder (read-only). */
  async status(): Promise<StatusRow[]> {
    const claimed = await this.all((after) =>
      this.deps.messages.findClaimedForGmail({ limit: PAGE, ...(after ? { after } : {}) }),
    );
    const rows: StatusRow[] = [];
    for (const m of claimed) {
      const messageId = m.rfcMessageIdGenerated;
      if (messageId === undefined) continue;
      const gmail = await this.reader().locate({
        messageId,
        ...(m.gmailDraftUid !== undefined ? { uid: m.gmailDraftUid } : {}),
        ...(m.gmailDraftUidValidity !== undefined ? { uidValidity: m.gmailDraftUidValidity } : {}),
      });
      rows.push({
        message: m,
        current: m.status === 'draft' || m.status === 'approved',
        confirmed: m.appendedAt !== undefined,
        gmail,
      });
    }
    return rows;
  }
}
