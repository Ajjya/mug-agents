import type { Speaker } from '../domain/speaker.schema.js';
import { isEntityId } from '../domain/common.js';
import { checkSpeakerAddress } from '../domain/speaker-address.js';
import {
  CURSOR_KEYS,
  DECIDED_BY,
  isStringifiedNothing,
  type CandidateThread,
  type ContactRole,
  type DecidedBy,
  type FolderCursor,
  type EventLinkResult,
  type EventUnlinkedReason,
  type InboundMessage,
  type InboundMessageInput,
  type InboxCursor,
} from '../domain/inbox.schema.js';
import { ProviderUnavailableError } from '../llm/errors.js';
import { DuplicateKeyError } from '../repositories/base.repository.js';
import type { EventsRepository } from '../repositories/events.repository.js';
import type { OrganisationsRepository } from '../repositories/organisations.repository.js';
import type { SpeakersRepository } from '../repositories/speakers.repository.js';
import type { TasksRepository } from '../repositories/tasks.repository.js';
import { allPages } from '../agents/planner/plan-persistence.js';
import { inboxTaskKey, inboxTaskTitle, reconcileInboxTasks, triageLabel } from './inbox-tasks.js';
import { UNKNOWN_SENDER, parseAddress, parseAddressList } from './address.js';
import { observeCandidateRefs, recordCandidate } from './candidates.js';
import { MessageGoneError } from './gmail.transport.js';
import type { GmailClient, GmailMetadata, MessageRef } from './gmail.transport.js';
import type { InboxConfig } from './inbox.config.js';
import { type EventLinkMessage, type EventLinkRule, planEventLinks } from './event-linking.js';
import {
  type LinkResult,
  type SenderLink,
  addressLink,
  decideSenderLink,
  recordInbound,
  resolveLink,
  senderLinkKey,
  storedSenderLink,
} from './linking.js';
import { fromOtherMembers } from './thread-resolution.js';
import { prepareBody } from './normalise.js';
import {
  type RoleImportPlan,
  type RolesFile,
  planRoleImport,
  renderRolesFile,
} from './roles-file.js';
import { postalAddresses, redactForTriage } from './redact.js';
import { classify, ruleSummary, type Classification } from './rules.js';
import type {
  AdmittedThreadsRepository,
  CandidateThreadsRepository,
  ContactsRepository,
  ExcludedThreadsRepository,
  InboundMessagesRepository,
  InboxCursorRepository,
} from './repositories.js';
import type { Triager } from './triage.js';
import { rolelessSenders, type RolelessSender } from './role-proposals.js';

export interface InboxDeps {
  gmail: GmailClient;
  inbound: InboundMessagesRepository;
  admitted: AdmittedThreadsRepository;
  excluded: ExcludedThreadsRepository;
  candidates: CandidateThreadsRepository;
  contacts: ContactsRepository;
  cursor: InboxCursorRepository;
  speakers: SpeakersRepository;
  events: EventsRepository;
  organisations: OrganisationsRepository;
  tasks: TasksRepository;
  triager: Triager;
  config: InboxConfig;
  /** Counts and flags only. Never a subject, an address or any text from a message. */
  log: (message: string, fields?: Record<string, number | string | boolean>) => void;
}

export interface ReconcileTasksReport {
  /** Messages with a triage (done or failed) whose tasks were reconciled. */
  considered: number;
  /** Still pending triage: left alone. */
  skippedPending: number;
  tasks: PollReport['tasks'];
  written: boolean;
}

export interface RetriageReport extends PollReport {
  /** Messages considered for re-triage. */
  considered: number;
}

export interface BackfillReport {
  /** Stored messages whose structure had never been read. */
  needed: number;
  checked: number;
  /** Of those checked: how many carry a List-Unsubscribe header / a calendar part. */
  withListUnsubscribe: number;
  withCalendarPart: number;
  /** Stored messages whose Gmail id was not found in either label folder (moved or unlabelled since). */
  notFound: number;
}

export interface PollOptions {
  /** Only consider messages received on or after this date (a narrowing; the label still scopes). */
  since?: string;
  /** Report what would be stored: reads headers only, fetches no body, calls no model, writes nothing. */
  dryRun?: boolean;
  now?: Date;
}

export interface PollReport {
  /** Gmail ids stored by this poll. */
  stored: string[];
  alreadyStored: number;
  /** Seen, not in scope, and dropped (nothing stored, no body fetched). */
  dropped: number;
  droppedExcluded: number;
  candidatesRecorded: number;
  skippedOutbound: number;
  triaged: number;
  triageFailed: number;
  /**
   * Messages stopped by the per-message deadline (TRIAGE_MESSAGE_DEADLINE_MS): marked failed with the reason and
   * counted HERE, not in `triageFailed` (which is the models not holding the schema).
   */
  triageDeadlineStopped: number;
  /** Left pending because the provider was unavailable; retried on the next poll. */
  triagePending: number;
  /** Pending messages left alone because their thread has been excluded since they were stored. */
  triageSkippedExcluded: number;
  /** Why, when the adapter's cursor no longer meant anything: the whole label was listed again. Not a normal poll. */
  cursorReset?: string;
  /** This transport had no cursor yet: its first poll read mail received since this date (M11). */
  seededFrom?: string;
  /** A sweep hit GMAIL_SWEEP_MAX_PAGES: the rest is picked up by the next poll. */
  sweepTruncated: boolean;
  /**
   * Of the messages triaged by this run, how each one's intent was decided. `model` is the model alone;
   * `lookup_*` is a known sender (intent fixed, the model still asked for the rest unless the role is
   * noise); `rule_*` never reached a model.
   */
  decidedBy: Record<DecidedBy, number>;
  /**
   * Platform mail (a contact with role `platform`: Meetup, Luma, Slack) that arrived in this poll, per sender.
   * Kept and decided with no model call; counted so the volume is visible before anything is built on it.
   */
  platform: Record<string, number>;
  /** Messages for which a provider call was made (decidedBy `model`, or a lookup that still asked the model). */
  reachedModel: number;
  /** Messages where two deciders gave DIFFERENT intents: the earlier won and the disagreement is counted here. */
  ruleConflicts: number;
  /** Wall-clock of the whole poll. */
  elapsedMs: number;
  /** Inbox tasks reconciled with the triage this run made (src/inbox/inbox-tasks.ts). */
  tasks: { raised: number; kept: number; cancelled: number };
  /** `--dry-run` only. */
  wouldStore: { gmailId: string; threadId: string; receivedAt: string; subject: string }[];
}

export interface RelinkReport {
  /** Messages with no speaker or organisation link, not confirmed by a human, examined by the sender rules. */
  considered: number;
  /** Linked to a speaker or organisation by this run. */
  moved: number;
  stillUnlinked: number;
  byAddress: number;
  byThread: number;
  /** Left unlinked because the thread is linked to two or more different speakers or organisations. */
  threadDisagrees: number;
  /** Platform senders are never linked to a speaker (they still go through the event rules). */
  skippedPlatform: number;
  /** In an excluded thread: left alone by both phases. */
  skippedExcluded: number;
  /** M4d: the event rules (src/inbox/event-linking.ts). */
  events: EventRelinkReport;
  dryRun: boolean;
}

export interface EventRelinkReport {
  /** Messages the event rules looked at (every stored message outside an excluded thread). */
  considered: number;
  /** Already linked to an event before this run, and left as they are; `manual` of them by a human. */
  alreadyLinked: number;
  manual: number;
  /** Linked by this run, per rule. */
  byRule: Record<EventLinkRule, number>;
  /** Two or more candidate events: NOT linked, on purpose. Where you learn which alias to add or remove. */
  ambiguous: {
    messageId: string;
    receivedAt: string;
    subject: string;
    reason: Exclude<EventUnlinkedReason, 'no_candidate'>;
    candidates: { eventId: string; title: string; rule: EventLinkRule }[];
  }[];
  unusedAliases: { eventId: string; title: string; alias: string }[];
  unusedExternalIds: { eventId: string; title: string; externalId: string }[];
  /** No rule spoke: a normal outcome. */
  stillUnlinked: number;
  /** Every message left without an event, by the reason stored on it (`eventLinkResult`). */
  unlinkedReasons: Record<EventUnlinkedReason, number>;
}

export interface RepairBodiesReport {
  /** Stored messages looked at. */
  considered: number;
  /** Messages whose stored body normalisation would change (changed, when `written`). */
  wouldChange: number;
  /** Of those, how many the INBOX_BODY_MAX_CHARS cap would cut. */
  wouldTruncate: number;
  /** Characters of body that would go. */
  charsRemoved: number;
  alreadyNormalised: number;
  /** A stored body that is the string "undefined" or "null": it needs a re-fetch, not a repair. Left alone. */
  leftAloneBadBody: number;
  /**
   * Every stored message this command CANNOT repair, named: its id and Gmail id, and why. Normalisation works on
   * the stored text, so a message whose original body was never stored (the string "undefined", or nothing at
   * all) can only be recovered by re-fetching it from Gmail. No subject or address is printed.
   */
  unrepairable: { id: string; gmailId: string; reason: string }[];
  /** Messages whose quoted reply history was (or would be) split off into `bodyFull`. */
  split: number;
  /** Characters of quoted history moved out of `bodyText` by the split, all messages together. */
  charsMovedOut: number;
  /**
   * The five longest stored bodies AFTER the run (what they would be, on a dry run): ids and lengths only, so
   * the output alone shows whether the split happened. Bodies sitting at the cap mean it did not.
   */
  longestAfter: { id: string; gmailId: string; length: number; truncated: boolean }[];
  written: boolean;
}

export class InboxLabelMissingError extends Error {
  constructor(public readonly label: string) {
    super(
      `The Gmail label "${label}" does not exist. Create it in Gmail first: an absent label is an error, never "everything".`,
    );
    this.name = 'InboxLabelMissingError';
  }
}

export class InboxInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InboxInputError';
  }
}

const emptyReport = (): PollReport => ({
  tasks: { raised: 0, kept: 0, cancelled: 0 },
  stored: [],
  alreadyStored: 0,
  dropped: 0,
  droppedExcluded: 0,
  candidatesRecorded: 0,
  skippedOutbound: 0,
  triaged: 0,
  triageFailed: 0,
  triageDeadlineStopped: 0,
  triagePending: 0,
  triageSkippedExcluded: 0,
  sweepTruncated: false,
  decidedBy: Object.fromEntries(DECIDED_BY.map((d) => [d, 0])) as Record<DecidedBy, number>,
  platform: {},
  reachedModel: 0,
  ruleConflicts: 0,
  elapsedMs: 0,
  wouldStore: [],
});

const OUTBOUND_LABELS = ['SENT', 'DRAFT'];

/** `2026-11-01` or an ISO instant -> `YYYY-MM-DD`. */
function sinceDate(value: string): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime()))
    throw new InboxInputError(`--since must be an ISO date, got "${value}"`);
  return d.toISOString().slice(0, 10);
}

/** The thread-level access-control state for ONE poll: what the database says, plus (dry-run) what it would say. */
class Scope {
  private readonly excludedCache = new Map<string, boolean>();
  private readonly wouldAdmit = new Set<string>();

  constructor(
    private readonly deps: InboxDeps,
    private readonly dryRun: boolean,
    private readonly now: Date,
  ) {}

  async isExcluded(threadId: string): Promise<boolean> {
    const cached = this.excludedCache.get(threadId);
    if (cached !== undefined) return cached;
    const row = await this.deps.excluded.findByThreadId(threadId);
    const value = row?.status === 'excluded';
    this.excludedCache.set(threadId, value);
    return value;
  }

  async isAdmitted(threadId: string): Promise<boolean> {
    if (this.wouldAdmit.has(threadId)) return true;
    return (await this.deps.admitted.findByThreadId(threadId)) !== null;
  }

  /** The label admitted this thread. The stronger label wins over a candidate record. */
  async admitByLabel(threadId: string): Promise<void> {
    if (this.dryRun) {
      this.wouldAdmit.add(threadId);
      return;
    }
    if ((await this.deps.admitted.findByThreadId(threadId)) === null) {
      try {
        await this.deps.admitted.insert({
          threadId,
          admittedAt: this.now.toISOString(),
          admittedBy: 'label',
        });
      } catch (err) {
        if (!(err instanceof DuplicateKeyError)) throw err;
      }
    }
    const candidate = await this.deps.candidates.findByThreadId(threadId);
    if (candidate && candidate.state !== 'admitted') {
      await this.deps.candidates.updateWithRetry(candidate._id, () => ({
        state: 'admitted' as const,
        decidedAt: this.now.toISOString(),
      }));
    }
  }
}

export class InboxService {
  constructor(private readonly deps: InboxDeps) {}

  // =============================================================================================
  // poll
  // =============================================================================================

  /**
   * The order below is what makes the scope guarantee (spec 1) hold:
   *  1. resolve both labels to their folders via LIST; a label that has no folder aborts BEFORE any listing;
   *  2. ask the adapter for what the folder gained since ITS stored cursor (opaque here). Both transports
   *     report a message when it is LABELLED, however long ago it arrived. A transport with no cursor yet,
   *     beside stored mail, is seeded from the newest stored message's date (specs/M11), not from the start;
   *  3. every listed message has its ENVELOPE read first (never a body), and only a message that carries
   *     the label goes on to a body fetch; anything else is dropped;
   *  4. the body that comes back is checked AGAIN against the same rule before it is stored;
   *  5. each message is stored before the next one is read, and the cursor is saved after each page, so a poll
   *     that fails keeps what it did: the next one lists from the last finished page, and fetches nothing that is
   *     stored. A cursor that no longer means anything is discarded and the folder swept again (bounded).
   * Mail that is NOT in a label folder is not reachable at all: INBOX and All Mail are never opened.
   */
  async poll(options: PollOptions = {}): Promise<PollReport> {
    const now = options.now ?? new Date();
    const startedAt = Date.now();
    const dry = options.dryRun === true;
    const { gmail, config } = this.deps;
    const report = emptyReport();

    const labelId = await gmail.resolveLabelId(config.label);
    if (labelId === null) throw new InboxLabelMissingError(config.label);
    const candidateId = await gmail.resolveLabelId(config.candidateLabel);
    if (candidateId === null) throw new InboxLabelMissingError(config.candidateLabel);

    let cursor = await this.deps.cursor.get(gmail.transport);
    const prior = cursor?.folders?.find((f) => f.folder === labelId);
    const since = options.since ? sinceDate(options.since) : undefined;
    // A first run, or one that failed before its first page was done: the start it wrote down still holds.
    const firstSeed = cursor === null ? await this.seedDate(now) : undefined;
    const seed = cursor?.folders?.length ? undefined : (cursor?.seededFrom ?? firstSeed);
    if (seed !== undefined && since === undefined) report.seededFrom = seed;
    if (cursor === null && !dry)
      cursor = await this.deps.cursor.insert({
        key: CURSOR_KEYS[gmail.transport],
        folders: [],
        ...(seed === undefined ? {} : { seededFrom: seed }),
      });
    const scope = new Scope(this.deps, dry, now);
    const ctx: PollCtx = { labelId, candidateId, scope, report, now, dry, seen: new Set() };

    // ---- 2/3/4: the label folder, from the cursor (or from 0 with --since: a deliberate re-read) ----
    // With --since the sweep re-reads old mail on purpose and the cursor is left where it was.
    for await (const page of this.pages(
      labelId,
      since ?? seed,
      since ? undefined : prior,
      report,
    )) {
      await this.processLabelled(page.refs, ctx);
      if (cursor && !dry && !since) await this.saveCursor(cursor, page.cursor, now, report);
    }

    // ---- candidates: ENVELOPE only, except for a thread that has since been admitted. The candidate
    // folder has NO cursor: it is small, it is re-listed (ids only) each poll, and that is how `admit`
    // reaches the bodies of a thread's messages that were first seen as candidates.
    const candidates = await this.sweep(candidateId, since, undefined, report);
    await this.processCandidates(candidates, ctx);

    if (!dry) {
      await this.triagePending(report);
      if (cursor && !since)
        await this.deps.cursor.updateWithRetry(cursor._id, () => ({
          lastPollAt: now.toISOString(),
        }));
    }
    report.elapsedMs = Date.now() - startedAt;
    this.deps.log('inbox poll', {
      stored: report.stored.length,
      alreadyStored: report.alreadyStored,
      dropped: report.dropped,
      droppedExcluded: report.droppedExcluded,
      candidatesRecorded: report.candidatesRecorded,
      skippedOutbound: report.skippedOutbound,
      triaged: report.triaged,
      triageFailed: report.triageFailed,
      triageDeadlineStopped: report.triageDeadlineStopped,
      triagePending: report.triagePending,
      reachedModel: report.reachedModel,
      ruleConflicts: report.ruleConflicts,
      elapsedMs: report.elapsedMs,
      cursorReset: report.cursorReset !== undefined,
      ...(report.seededFrom ? { seededFrom: report.seededFrom } : {}),
      sweepTruncated: report.sweepTruncated,
      dryRun: dry,
    });
    return report;
  }

  /**
   * Where a transport with no cursor starts when mail is already stored: the day before the newest stored message
   * was received (IMAP's SINCE compares calendar days in the server's time zone). A stored message dated after now
   * is not counted: it would move the start past real mail, which would then never be read. Undefined with nothing stored:
   * that is a first backfill, bounded as ever.
   */
  private async seedDate(now: Date): Promise<string | undefined> {
    const newest = await this.deps.inbound.newestReceivedAt(now);
    if (newest === null) return undefined;
    return new Date(Date.parse(newest) - 86_400_000).toISOString().slice(0, 10);
  }

  /** All of a folder's pages together: ids only, for the callers that keep no cursor. */
  private async sweep(
    folder: string,
    since: string | undefined,
    prior: FolderCursor | undefined,
    report: PollReport,
  ): Promise<MessageRef[]> {
    const refs: MessageRef[] = [];
    for await (const page of this.pages(folder, since, prior, report)) refs.push(...page.refs);
    return refs;
  }

  /** What the folder gained since the cursor, at most `sweepMaxPages` pages. The adapter decides what that means. */
  private async *pages(
    folder: string,
    since: string | undefined,
    prior: FolderCursor | undefined,
    report: PollReport,
  ): AsyncGenerator<{ refs: MessageRef[]; cursor: FolderCursor }> {
    const { gmail, config } = this.deps;
    let cursor = prior;
    for (let page = 1; ; page++) {
      const r = await gmail.listMessageRefs({
        labelId: folder,
        ...(since ? { since } : {}),
        cursor,
        limit: config.sweepPageSize,
      });
      if (r.reset && report.cursorReset === undefined) {
        report.cursorReset = r.reset;
        // Said when it happens, so a poll that then fails has said it too.
        this.deps.log('RESYNC: the whole label is listed again', { why: r.reset });
      }
      cursor = r.cursor;
      yield { refs: r.refs, cursor };
      if (!r.hasMore) return;
      if (page >= config.sweepMaxPages) {
        report.sweepTruncated = true;
        return;
      }
    }
  }

  /** Refs from the label folder. Envelope first; the label decides, not the listing. Each is stored before the next is read. */
  private async processLabelled(refs: readonly MessageRef[], ctx: PollCtx): Promise<void> {
    const known = await this.deps.inbound.knownGmailIds(refs.map((r) => r.id));
    const unlabelled: { ref: MessageRef; meta: GmailMetadata }[] = [];
    for (const ref of refs) {
      if (ctx.seen.has(ref.id)) continue;
      ctx.seen.add(ref.id);
      if (known.has(ref.id)) {
        ctx.report.alreadyStored++;
        continue;
      }
      if (await ctx.scope.isExcluded(ref.threadId)) {
        ctx.report.droppedExcluded++;
        continue;
      }
      await this.unlessGone(ctx, async () => {
        const meta = await this.deps.gmail.getMetadata(ref);
        // NOT admitted here. The label seen in the envelope is a claim; fetchAndStore admits the thread only
        // after the body that comes back confirms it (otherwise its re-check would be checking itself).
        if (meta.labelIds.includes(ctx.labelId)) await this.fetchAndStore(ref, ctx, meta);
        else unlabelled.push({ ref, meta });
      });
    }
    // What carries the label admits its thread; the rest comes after, when admission is known.
    for (const { ref, meta } of unlabelled) {
      if (await ctx.scope.isAdmitted(meta.threadId)) await this.fetchAndStore(ref, ctx, meta);
      else if (meta.labelIds.includes(ctx.candidateId)) await this.noteCandidate(meta, ctx);
      else ctx.report.dropped++; // listed (a wrong query, say) but not ours: dropped, no body fetch
    }
  }

  /** A message deleted or unlabelled between the listing and the read is dropped; the poll goes on. */
  private async unlessGone(ctx: PollCtx, read: () => Promise<void>): Promise<void> {
    try {
      await read();
    } catch (err) {
      if (!(err instanceof MessageGoneError)) throw err;
      ctx.report.dropped++;
    }
  }

  /** Candidate refs: only threads not yet known have their ENVELOPE read, once. */
  private async processCandidates(refs: readonly MessageRef[], ctx: PollCtx): Promise<void> {
    const known = await this.deps.inbound.knownGmailIds(refs.map((r) => r.id));
    const fresh: MessageRef[] = [];
    const admittedRefs: MessageRef[] = [];
    for (const ref of refs) {
      if (ctx.seen.has(ref.id) || known.has(ref.id)) continue;
      if (await ctx.scope.isExcluded(ref.threadId)) continue;
      if (await ctx.scope.isAdmitted(ref.threadId)) admittedRefs.push(ref);
      else fresh.push(ref);
    }
    for (const ref of fresh) ctx.seen.add(ref.id);
    // A message in the candidate folder whose THREAD is admitted (by a human, or by the strong label on
    // another message) is in scope like any other: thread-level admission (spec 1a).
    for (const ref of admittedRefs) {
      ctx.seen.add(ref.id);
      await this.unlessGone(ctx, async () => {
        await this.fetchAndStore(ref, ctx, await this.deps.gmail.getMetadata(ref));
      });
    }
    const r = await observeCandidateRefs(fresh, this.deps.gmail, {
      candidateLabelId: ctx.candidateId,
      candidates: this.deps.candidates,
      now: ctx.now,
      dryRun: ctx.dry,
    });
    ctx.report.candidatesRecorded += r.recorded;
    ctx.report.dropped += r.rejected; // listed as a candidate, but its own envelope says otherwise
  }

  private async noteCandidate(meta: GmailMetadata, ctx: PollCtx): Promise<void> {
    const outcome = await recordCandidate(meta, {
      candidateLabelId: ctx.candidateId,
      candidates: this.deps.candidates,
      now: ctx.now,
      dryRun: ctx.dry,
    });
    if (outcome === 'recorded') ctx.report.candidatesRecorded++;
  }

  /**
   * The ONLY place a body is fetched, and only for a message already shown (by its headers, or by the
   * admitted thread it belongs to) to be in scope. The response is checked once more before anything
   * is stored.
   */
  private async fetchAndStore(ref: MessageRef, ctx: PollCtx, meta: GmailMetadata): Promise<void> {
    const { gmail } = this.deps;
    // Our own side of the conversation is not inbound mail. Its labels are known BEFORE any body fetch
    // (from the envelope's labels), so its body is never fetched at all.
    if (meta.labelIds.some((l) => OUTBOUND_LABELS.includes(l))) {
      ctx.report.skippedOutbound++;
      return;
    }
    if (ctx.dry) {
      const m = meta;
      // Dry run: the envelope is all there is. A label in them admits the thread IN MEMORY, so later
      // messages of that thread show up as they would on a real poll. Nothing is written.
      if (m.labelIds.includes(ctx.labelId)) await ctx.scope.admitByLabel(m.threadId);
      ctx.report.wouldStore.push({
        gmailId: m.id,
        threadId: m.threadId,
        receivedAt: m.receivedAt,
        subject: m.headers.subject ?? '',
      });
      return;
    }
    const full = await gmail.getFull(ref);
    // The re-check (spec 1.3), on what actually came back and NOT circular: the message's own labels, or
    // an admission that already existed BEFORE this fetch. A thread is admitted by a label only after this
    // passes, never before, so a stale claim (a history record, a label removed since the headers were
    // read) cannot admit the thread and then pass its own check.
    const labelledNow = full.labelIds.includes(ctx.labelId);
    const inScope = labelledNow || (await ctx.scope.isAdmitted(full.threadId));
    if (!inScope || (await ctx.scope.isExcluded(full.threadId))) {
      ctx.report.dropped++;
      return;
    }
    if (labelledNow) await ctx.scope.admitByLabel(full.threadId);
    if (full.labelIds.some((l) => OUTBOUND_LABELS.includes(l))) {
      ctx.report.skippedOutbound++; // our own side of the conversation is not inbound mail
      return;
    }
    const from = parseAddress(full.headers.from) ?? UNKNOWN_SENDER;
    // A platform (Meetup, Luma, Slack) is data, not correspondence: it is never linked to a speaker,
    // never moves `lastInboundAt` (so it can never pause a chase), and is not recorded as having "replied".
    const platform = await this.isPlatformSender(from.address);
    const link: LinkResult = platform
      ? { linkState: 'unlinked', eventIds: [] }
      : await resolveLink({ fromAddress: from.address, threadId: full.threadId }, this.deps);
    // Effects first and idempotent: a crash before the insert leaves chasing PAUSED, the safe side.
    if (link.speakerId && link.eventIds.length > 0) {
      await recordInbound(this.deps.speakers, link.speakerId, link.eventIds, full.receivedAt);
    }
    if (!platform) await this.noteContact(from, link);
    // Prepared at ingestion (new messages only): quoted history split off FIRST, then entities decoded, padding
    // and runs of whitespace collapsed, then the cap. Stored documents are never rewritten by a poll
    // (`repair-bodies` does that, with the same pipeline).
    const body = prepareBody(full.bodyText, this.deps.config.bodyMaxChars);
    const redacted = redactForTriage(body.text, this.deps.config.triageMaxChars);
    const input: InboundMessageInput = {
      gmailId: full.id,
      threadId: full.threadId,
      ...(full.headers.messageId ? { rfcMessageId: full.headers.messageId } : {}),
      receivedAt: full.receivedAt,
      from,
      to: parseAddressList(full.headers.to),
      ...(full.headers.cc ? { cc: parseAddressList(full.headers.cc) } : {}),
      ...(full.headers.replyTo ? { replyTo: parseAddressList(full.headers.replyTo) } : {}),
      ...(full.headers.inReplyTo ? { inReplyTo: full.headers.inReplyTo.trim() } : {}),
      ...(full.headers.references
        ? { references: full.headers.references.split(/\s+/).filter(Boolean) }
        : {}),
      subject: full.headers.subject ?? '',
      bodyText: body.text,
      bodyTruncated: body.truncated,
      ...(body.full === undefined ? {} : { bodyFull: body.full }),
      bodyRedacted: redacted,
      bodySnippet: redacted.slice(0, 200),
      // M9: the addresses the redaction masked, read in code before any model sees the body.
      postalAddresses: postalAddresses(body.text),
      labelIds: full.labelIds,
      attachments: full.attachments,
      ...(full.headers.listUnsubscribe ? { listUnsubscribe: full.headers.listUnsubscribe } : {}),
      hasCalendarPart: full.hasCalendarPart,
      structureCheckedAt: ctx.now.toISOString(),
      classification: 'personal',
      triageState: 'pending',
      ...(link.speakerId ? { linkedSpeakerId: link.speakerId } : {}),
      ...(link.organisationId ? { linkedOrganisationId: link.organisationId } : {}),
      ...(link.eventId
        ? {
            linkedEventId: link.eventId,
            eventLinkedBy: 'sender' as const,
            eventLinkResult: 'linked' as const,
          }
        : {}),
      linkState: link.linkState,
    };
    const { created } = await this.deps.inbound.insert(input);
    if (created && platform) {
      ctx.report.platform[from.address] = (ctx.report.platform[from.address] ?? 0) + 1;
    }
    if (created) ctx.report.stored.push(full.id);
    else ctx.report.alreadyStored++;
  }

  /** A contact a human has told us is a platform: its mail is operational data, not correspondence. */
  private async isPlatformSender(address: string): Promise<boolean> {
    if (address === UNKNOWN_SENDER.address) return false;
    return (await this.deps.contacts.findByAddress(address))?.role === 'platform';
  }

  /** A person who writes to us is a fact about correspondence, not permission to write to them. */
  private async noteContact(
    from: { name?: string | undefined; address: string },
    link: { speakerId?: string; organisationId?: string },
  ): Promise<void> {
    if (from.address === UNKNOWN_SENDER.address) return;
    const existing = await this.deps.contacts.findByAddress(from.address);
    if (!existing) {
      try {
        await this.deps.contacts.insert({
          ...(from.name ? { name: from.name } : {}),
          address: from.address,
          ...(link.speakerId ? { speakerId: link.speakerId } : {}),
          ...(link.organisationId ? { organisationId: link.organisationId } : {}),
          addedBy: 'inbox',
          addedAt: new Date().toISOString(),
          source: 'replied_to_us',
        });
      } catch (err) {
        if (!(err instanceof DuplicateKeyError)) throw err;
      }
      return;
    }
    if (
      (!existing.speakerId && link.speakerId) ||
      (!existing.organisationId && link.organisationId)
    ) {
      await this.deps.contacts.updateWithRetry(existing._id, () => ({
        ...(!existing.speakerId && link.speakerId ? { speakerId: link.speakerId } : {}),
        ...(!existing.organisationId && link.organisationId
          ? { organisationId: link.organisationId }
          : {}),
      }));
    }
  }

  // =============================================================================================
  // triage
  // =============================================================================================

  /** Triages whatever is pending. The model sees the REDACTED body, which is what is stored. */
  private async triagePending(
    report: PollReport,
    only?: readonly InboundMessage[],
    options: { tasks: boolean } = { tasks: true },
  ): Promise<void> {
    for (const m of only ?? (await this.deps.inbound.findByTriageState('pending', 200))) {
      // Exclusion is checked HERE, at the moment of the provider call, not when the message was stored:
      // a thread excluded after its messages were stored (while the provider was down, say) must not
      // have its body sent afterwards. The message stays as it is; lifting the exclusion lets it proceed.
      if ((await this.deps.excluded.findByThreadId(m.threadId))?.status === 'excluded') {
        report.triageSkippedExcluded++;
        continue;
      }
      try {
        const { verdict, overridden } = await this.classifyStored(m);
        if (overridden.length > 0) report.ruleConflicts++;
        const triagedAt = new Date().toISOString();
        if (verdict.mode === 'rule') {
          // Decided in code: no model, no provider call, nothing leaves the machine.
          const summary = ruleSummary(verdict.intent, verdict.decidedBy);
          await this.deps.inbound.update(m._id, {
            triageState: 'done',
            triage: summary,
            triagedAt,
          });
          report.triaged++;
          report.decidedBy[verdict.decidedBy]++;
          if (options.tasks) await this.reconcileTasks(m, summary, report);
          continue;
        }
        const out = await this.deps.triager.run(
          m.bodyRedacted,
          m.attachments,
          verdict.mode === 'fixed-intent'
            ? { intent: verdict.intent, decidedBy: verdict.decidedBy }
            : undefined,
        );
        report.reachedModel++;
        if (out.ok) {
          await this.deps.inbound.update(m._id, {
            triageState: 'done',
            triage: out.summary,
            triagedAt,
          });
          report.triaged++;
          report.decidedBy[verdict.mode === 'fixed-intent' ? verdict.decidedBy : 'model']++;
        } else {
          await this.deps.inbound.update(m._id, {
            triageState: 'failed',
            triageFailure: out.issues,
            triagedAt,
          });
          if (out.reason === 'deadline') report.triageDeadlineStopped++;
          else report.triageFailed++;
        }
        // Platform mail raises no task, a failed classification of it included.
        const platform =
          verdict.mode === 'fixed-intent' && verdict.intent === 'platform_notification';
        if (options.tasks)
          await this.reconcileTasks(m, out.ok ? out.summary : undefined, report, {
            write: true,
            platform,
          });
      } catch (err) {
        if (!(err instanceof ProviderUnavailableError)) throw err;
        report.triagePending++;
        return; // an outage: leave the rest pending, retry next poll
      }
    }
  }

  /**
   * Who is this sender to us, and what do the message's own headers say? Resolved from the speakers and
   * contacts a human maintains, then from the stored structure (List-Unsubscribe, calendar part).
   */
  private async classifyStored(m: InboundMessage): Promise<Classification> {
    const [speaker, contact] = await Promise.all([
      this.deps.speakers.findByEmail(m.from.address),
      this.deps.contacts.findByAddress(m.from.address),
    ]);
    return classify(
      {
        fromAddress: m.from.address,
        listUnsubscribe: m.listUnsubscribe,
        hasCalendarPart: m.hasCalendarPart,
        isSpeaker: speaker !== null,
        contactRole: contact?.role,
      },
      this.deps.config.documentShareSenders,
      this.deps.config.relaySenders,
    );
  }

  /**
   * Brings the message's tasks in line with its CURRENT triage (src/inbox/inbox-tasks.ts): raises the task the
   * triage calls for, keeps one that still matches, and cancels, with the reason, one the triage no longer calls
   * for. Run after every triage, a re-triage included: a task raised by an earlier triage that has since changed
   * is exactly the misleading task this exists to remove. Idempotent per message.
   */
  private async reconcileTasks(
    m: InboundMessage,
    summary: InboundMessage['triage'],
    report: Pick<PollReport, 'tasks'>,
    options: { write: boolean; platform?: boolean } = { write: true },
  ): Promise<void> {
    const desired = options.platform ? null : inboxTaskTitle(m, summary);
    const key = inboxTaskKey(m.gmailId);
    const plan = reconcileInboxTasks(
      await this.deps.tasks.findByMilestoneKey(key),
      desired,
      triageLabel(summary),
    );
    report.tasks.kept += plan.kept;
    report.tasks.cancelled += plan.cancel.length;
    if (plan.raise !== null) report.tasks.raised++;
    if (!options.write) return;
    for (const c of plan.cancel) {
      await this.deps.tasks.updateWithRetry(c.id, (t) =>
        t.status === 'open' || t.status === 'doing'
          ? { status: 'cancelled', cancelledReason: c.reason }
          : { status: t.status },
      );
    }
    if (plan.raise === null) return;
    await this.deps.tasks.insert({
      title: plan.raise,
      owner: 'organiser',
      status: 'open',
      source: 'agent',
      ...(m.linkedEventId ? { relatedEventId: m.linkedEventId } : {}),
      ...(m.linkedSpeakerId ? { relatedSpeakerId: m.linkedSpeakerId } : {}),
      milestoneKey: key,
    });
  }

  /**
   * `inbox reconcile-tasks`: every stored message's tasks against its STORED triage, with no model call. For
   * tasks raised before re-triage reconciled them. A dry run (the default) counts and writes nothing.
   */
  async reconcileAllTasks(options: { write?: boolean } = {}): Promise<ReconcileTasksReport> {
    const report: ReconcileTasksReport = {
      considered: 0,
      skippedPending: 0,
      tasks: { raised: 0, kept: 0, cancelled: 0 },
      written: options.write === true,
    };
    for (const m of await this.deps.inbound.findRecent(5000)) {
      if (m.triageState === 'pending') {
        report.skippedPending++;
        continue;
      }
      report.considered++;
      const summary = m.triageState === 'done' ? m.triage : undefined;
      // A failed triage of a known platform sender raises nothing, as at triage time.
      let platform = false;
      if (summary === undefined) {
        const { verdict } = await this.classifyStored(m);
        platform = verdict.mode !== 'model' && verdict.intent === 'platform_notification';
      }
      await this.reconcileTasks(m, summary, report, { write: options.write === true, platform });
    }
    return report;
  }

  /** After a page whose messages are all stored (or deliberately not): the next poll starts behind it. */
  private async saveCursor(
    cursor: InboxCursor,
    page: FolderCursor,
    now: Date,
    report: PollReport,
  ): Promise<void> {
    await this.deps.cursor.updateWithRetry(cursor._id, (c) => ({
      folders: [...(c.folders ?? []).filter((f) => f.folder !== page.folder), page],
      ...(report.cursorReset ? { lastUidValidityResetAt: now.toISOString() } : {}),
    }));
  }

  /**
   * Runs every stored message through the CURRENT triage (lookup, rules, then the model for what is left),
   * replacing its summary. For when the taxonomy or the rules changed. Each message's tasks are reconciled with
   * its new triage: a task the new triage no longer calls for is cancelled with the reason, one it does is
   * raised, and one a human has already done is not raised again.
   */
  async retriage(options: { limit?: number } = {}): Promise<RetriageReport> {
    const startedAt = Date.now();
    const report: RetriageReport = { ...emptyReport(), considered: 0 };
    const all = await this.deps.inbound.findRecent(options.limit ?? 5000);
    for (const m of all) {
      report.considered++;
      const pending = await this.deps.inbound.update(m._id, { triageState: 'pending' });
      await this.triagePending(report, [pending ?? m]);
      if (report.triagePending > 0) break; // a provider outage: the rest stay as they were
    }
    report.elapsedMs = Date.now() - startedAt;
    return report;
  }

  /**
   * Applies the ingestion body pipeline (split quoted history, normalise, cap) to STORED messages
   * (`inbox repair-bodies`); the uncut text goes to `bodyFull`, which is never overwritten once set (the
   * earliest original wins). A dry run (the default) counts and
   * writes nothing; `write: true` is required to change a document, and only the body and what is derived from
   * it (redacted text, snippet, truncation flag) are rewritten: never the triage result, so run `retriage` after
   * if the new input should be triaged. Idempotent: normalising normalised text changes nothing.
   */
  async repairBodies(options: { write?: boolean } = {}): Promise<RepairBodiesReport> {
    const report: RepairBodiesReport = {
      considered: 0,
      wouldChange: 0,
      wouldTruncate: 0,
      charsRemoved: 0,
      alreadyNormalised: 0,
      leftAloneBadBody: 0,
      unrepairable: [],
      split: 0,
      charsMovedOut: 0,
      longestAfter: [],
      written: options.write === true,
    };
    const lengths: RepairBodiesReport['longestAfter'] = [];
    const { config } = this.deps;
    for (const m of await this.deps.inbound.findRecent(100_000)) {
      report.considered++;
      const raw = await this.deps.inbound.getRawBody(m._id);
      if (raw === null) continue;
      if (isStringifiedNothing(raw)) {
        report.leftAloneBadBody++;
        report.unrepairable.push({
          id: m._id,
          gmailId: m.gmailId,
          reason: `the stored body is the string "${raw.trim()}": the original was never stored, re-fetch it from Gmail`,
        });
        continue;
      }
      if (raw.trim() === '') {
        report.unrepairable.push({
          id: m._id,
          gmailId: m.gmailId,
          reason:
            'the stored body is empty (an HTML-only or unreadable message whose text was never stored): re-fetch it from Gmail',
        });
        continue;
      }
      // The same pipeline as ingestion: split, THEN normalise, THEN cap.
      const n = prepareBody(raw, config.bodyMaxChars);
      // The truncated flag is sticky. A body an earlier run cut to exactly the cap is no longer OVER the cap, so
      // normalising it again says "not cut"; that is about this pass, not about the message. Only a split clears
      // the flag: the history it removed is where the cut was, and the newest message is then whole.
      const truncated = n.truncated || (n.full === undefined && m.bodyTruncated === true);
      if (n.full === undefined && n.text === raw && m.bodyTruncated === truncated) {
        report.alreadyNormalised++;
        lengths.push({
          id: m._id,
          gmailId: m.gmailId,
          length: raw.length,
          truncated: m.bodyTruncated,
        });
        continue;
      }
      report.wouldChange++;
      if (n.full !== undefined) {
        report.split++;
        report.charsMovedOut += n.quotedChars ?? 0;
      }
      if (n.truncated) report.wouldTruncate++;
      report.charsRemoved += raw.length - n.text.length;
      lengths.push({
        id: m._id,
        gmailId: m.gmailId,
        length: n.text.length,
        truncated,
      });
      if (options.write !== true) continue;
      const redacted = redactForTriage(n.text, config.triageMaxChars);
      await this.deps.inbound.repairBody(m._id, {
        bodyText: n.text,
        bodyRedacted: redacted,
        bodySnippet: redacted.slice(0, 200),
        bodyTruncated: truncated,
        ...(n.full === undefined ? {} : { bodyFull: n.full }),
      });
    }
    report.longestAfter = lengths.sort((a, b) => b.length - a.length).slice(0, 5);
    return report;
  }

  /**
   * Re-runs the DETERMINISTIC linking rules over stored messages. No Gmail, no model, nothing refetched; a name
   * match never links. Two phases:
   *
   *  1. sender: a message with no speaker or organisation link (and not confirmed by a human) goes through the M4a
   *     rules, sender address then thread inheritance. Platform senders are skipped here. A message that links also
   *     moves its speaker's `lastInboundAt` (chasing someone who has written back is the worst failure there is).
   *  2. event (M4d): every message with no event link goes through the event rules (src/inbox/event-linking.ts),
   *     platform mail included. A link already stored, by a human or otherwise, is never changed.
   *
   * Oldest first. A dry run sees phase 1's would-be links in phase 2. Running it twice changes nothing the second time.
   */
  async relink(options: { dryRun?: boolean; limit?: number } = {}): Promise<RelinkReport> {
    const report: RelinkReport = {
      considered: 0,
      moved: 0,
      stillUnlinked: 0,
      byAddress: 0,
      byThread: 0,
      threadDisagrees: 0,
      skippedPlatform: 0,
      skippedExcluded: 0,
      events: {
        considered: 0,
        alreadyLinked: 0,
        manual: 0,
        byRule: { thread: 0, external_id: 0, alias: 0 },
        ambiguous: [],
        unusedAliases: [],
        unusedExternalIds: [],
        stillUnlinked: 0,
        unlinkedReasons: { no_candidate: 0, ambiguous_two_events: 0, ambiguous_thread_mention: 0 },
      },
      dryRun: options.dryRun === true,
    };
    const stored = (await this.deps.inbound.findRecent(options.limit ?? 10_000)).sort((a, b) =>
      a.receivedAt.localeCompare(b.receivedAt),
    );
    const excludedThreads = new Set<string>();
    for (const threadId of new Set(stored.map((m) => m.threadId))) {
      if ((await this.deps.excluded.findByThreadId(threadId))?.status === 'excluded')
        excludedThreads.add(threadId);
    }
    // What phase 1 linked (or, in a dry run, would link), so phase 2 sees it.
    const senderEvent = new Map<string, string>();

    // ---- phase 1: sender ----
    // Resolved per thread over every stored message at once (src/inbox/thread-resolution.ts), the same mechanism
    // the event rules use: what a message inherits does not depend on the order messages are looked at, so one pass
    // is final, a dry run sees exactly what a real run would do, and a second run changes nothing.
    const isTarget = (m: InboundMessage): boolean =>
      m.linkedSpeakerId === undefined &&
      m.linkedOrganisationId === undefined &&
      m.linkState !== 'confirmed_by_human';
    const own = new Map<string, SenderLink>();
    const platform = new Set<string>();
    const byAddress = new Map<string, SenderLink | undefined>();
    for (const m of stored) {
      if (!isTarget(m) || excludedThreads.has(m.threadId)) continue;
      if (await this.isPlatformSender(m.from.address)) {
        platform.add(m._id);
        continue;
      }
      if (!byAddress.has(m.from.address))
        byAddress.set(m.from.address, await addressLink(m.from.address, this.deps));
      const found = byAddress.get(m.from.address);
      if (found) own.set(m._id, found);
    }
    const inScopeForSender = stored.filter((m) => !excludedThreads.has(m.threadId));
    const threadLinks = fromOtherMembers(
      inScopeForSender.map((m) => {
        const said = storedSenderLink(m) ?? own.get(m._id);
        return { id: m._id, threadId: m.threadId, says: said ? [said] : [] };
      }),
      senderLinkKey,
    );
    const threadEvents = fromOtherMembers(
      inScopeForSender.map((m) => ({
        id: m._id,
        threadId: m.threadId,
        says: m.linkedEventId ? [m.linkedEventId] : [],
      })),
      (e) => e,
    );
    const speakers = new Map<string, Speaker | null>();
    for (const m of stored) {
      if (!isTarget(m)) continue;
      report.considered++;
      if (platform.has(m._id)) {
        report.skippedPlatform++;
        continue;
      }
      if (excludedThreads.has(m.threadId)) {
        report.skippedExcluded++;
        continue;
      }
      const links = threadLinks.get(m._id) ?? [];
      const speakerId =
        own.get(m._id)?.speakerId ?? (links.length === 1 ? links[0]?.speakerId : undefined);
      if (speakerId && !speakers.has(speakerId))
        speakers.set(speakerId, await this.deps.speakers.findById(speakerId));
      const speaker = speakerId ? speakers.get(speakerId) : undefined;
      const link = decideSenderLink({
        own: own.get(m._id),
        threadLinks: links,
        threadEvents: threadEvents.get(m._id) ?? [],
        ...(speaker ? { speaker } : {}),
      });
      if (link.linkState !== 'auto') {
        report.stillUnlinked++;
        if (link.threadDisagrees) report.threadDisagrees++;
        continue;
      }
      report.moved++;
      if (link.via === 'thread') report.byThread++;
      else report.byAddress++;
      const setsEvent = link.eventId !== undefined && m.linkedEventId === undefined;
      if (setsEvent) senderEvent.set(m._id, link.eventId as string);
      if (options.dryRun) continue;
      if (link.speakerId && link.eventIds.length > 0) {
        await recordInbound(this.deps.speakers, link.speakerId, link.eventIds, m.receivedAt);
      }
      await this.deps.inbound.update(m._id, {
        linkState: 'auto',
        ...(link.speakerId ? { linkedSpeakerId: link.speakerId } : {}),
        ...(link.organisationId ? { linkedOrganisationId: link.organisationId } : {}),
        ...(setsEvent
          ? {
              linkedEventId: link.eventId,
              eventLinkedBy: 'sender' as const,
              eventLinkResult: 'linked' as const,
            }
          : {}),
      });
    }

    // ---- phase 2: event ----
    const events = await allPages((after) =>
      this.deps.events.findMany({ limit: 200, ...(after ? { after } : {}) }),
    );
    const title = (id: string): string =>
      events.find((e) => e._id === id)?.title ?? '(unknown event)';
    const inScope = stored.filter((m) => !excludedThreads.has(m.threadId));
    const linkInput: EventLinkMessage[] = [];
    for (const m of inScope) {
      const linkedEventId = m.linkedEventId ?? senderEvent.get(m._id);
      linkInput.push({
        id: m._id,
        threadId: m.threadId,
        subject: m.subject,
        body: (await this.deps.inbound.getRawBody(m._id)) ?? '',
        ...(linkedEventId ? { linkedEventId } : {}),
        ...(m.eventLinkedBy ? { eventLinkedBy: m.eventLinkedBy } : {}),
      });
    }
    const plan = planEventLinks(linkInput, events);
    const er = report.events;
    er.considered = inScope.length;
    for (const m of inScope) {
      const d = plan.decisions.get(m._id);
      if (!d) continue;
      // The outcome is stored on every message, written only when it changes (a second run writes nothing).
      const result: EventLinkResult = d.kind === 'kept' || d.kind === 'link' ? 'linked' : d.reason;
      if (d.kind === 'kept') {
        er.alreadyLinked++;
        if (d.manual) er.manual++;
      } else if (d.kind === 'link') er.byRule[d.rule]++;
      else {
        er.unlinkedReasons[d.reason]++;
        if (d.kind === 'none') er.stillUnlinked++;
        else
          er.ambiguous.push({
            messageId: m._id,
            receivedAt: m.receivedAt,
            subject: m.subject,
            reason: d.reason,
            candidates: d.candidates.map((c) => ({ ...c, title: title(c.eventId) })),
          });
      }
      if (options.dryRun) continue;
      if (d.kind === 'link') {
        await this.deps.inbound.update(m._id, {
          linkedEventId: d.eventId,
          eventLinkedBy: d.rule,
          eventLinkResult: 'linked',
          ...(m.linkState === 'unlinked' ? { linkState: 'auto' as const } : {}),
        });
      } else if (m.eventLinkResult !== result) {
        await this.deps.inbound.update(m._id, { eventLinkResult: result });
      }
    }
    er.unusedAliases = plan.aliasHits
      .filter((h) => h.messages === 0)
      .map((h) => ({ eventId: h.eventId, title: title(h.eventId), alias: h.alias }));
    er.unusedExternalIds = plan.externalIdHits
      .filter((h) => h.messages === 0)
      .map((h) => ({ eventId: h.eventId, title: title(h.eventId), externalId: h.externalId }));
    return report;
  }

  /**
   * Reads List-Unsubscribe and the calendar part for STORED messages that were stored before those were
   * recorded. Headers and BODYSTRUCTURE only: no part is downloaded, nothing is stored that was not already
   * in scope, and a message outside both label folders (or in an excluded thread) is left alone.
   */
  async backfillStructure(): Promise<BackfillReport> {
    const { gmail, config } = this.deps;
    const labelId = await gmail.resolveLabelId(config.label);
    if (labelId === null) throw new InboxLabelMissingError(config.label);
    const candidateId = await gmail.resolveLabelId(config.candidateLabel);
    if (candidateId === null) throw new InboxLabelMissingError(config.candidateLabel);
    const stored = await this.deps.inbound.findRecent(10_000);
    const wanted = new Map(
      stored.filter((m) => m.structureCheckedAt === undefined).map((m) => [m.gmailId, m]),
    );
    const report: BackfillReport = {
      needed: wanted.size,
      checked: 0,
      withListUnsubscribe: 0,
      withCalendarPart: 0,
      notFound: 0,
    };
    const scratch = emptyReport();
    for (const folder of [labelId, candidateId]) {
      if (wanted.size === 0) break;
      const refs = await this.sweep(folder, undefined, undefined, scratch);
      for (const ref of refs) {
        const m = wanted.get(ref.id);
        if (!m) continue; // not stored: never read
        if ((await this.deps.excluded.findByThreadId(m.threadId))?.status === 'excluded') continue;
        const st = await gmail.getStructure(ref);
        await this.deps.inbound.update(m._id, {
          ...(st.listUnsubscribe ? { listUnsubscribe: st.listUnsubscribe } : {}),
          hasCalendarPart: st.hasCalendarPart,
          structureCheckedAt: new Date().toISOString(),
        });
        wanted.delete(ref.id);
        report.checked++;
        if (st.listUnsubscribe) report.withListUnsubscribe++;
        if (st.hasCalendarPart) report.withCalendarPart++;
      }
    }
    report.notFound = wanted.size;
    return report;
  }

  /**
   * M9: reads, in code, the postal addresses that redaction masked in STORED messages that have not had them read
   * (`postalAddresses` absent), from the stored body through the same steps as ingestion. A dry run (the default)
   * counts; `write: true` stores them. Nothing is sent anywhere; the redacted body is not touched.
   */
  async backfillAddresses(
    options: { write?: boolean } = {},
  ): Promise<{ considered: number; withAddresses: number; addresses: number; written: boolean }> {
    const report = {
      considered: 0,
      withAddresses: 0,
      addresses: 0,
      written: options.write === true,
    };
    for (const m of await this.deps.inbound.findRecent(100_000)) {
      if (m.postalAddresses !== undefined) continue;
      const raw = await this.deps.inbound.getRawBody(m._id);
      if (raw === null) continue;
      report.considered++;
      const found = postalAddresses(raw);
      if (found.length > 0) {
        report.withAddresses++;
        report.addresses += found.length;
      }
      if (options.write === true) await this.deps.inbound.update(m._id, { postalAddresses: found });
    }
    return report;
  }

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

  /** Everything the rule validation needs from the database, and nothing it should not (no bodies). */
  async validationInputs(): Promise<{
    messages: InboundMessage[];
    speakerEmails: Set<string>;
    contactRoles: Map<string, ContactRole>;
    documentShareSenders: string[];
    relaySenders: string[];
  }> {
    const messages = await this.deps.inbound.findRecent(10_000);
    const speakerEmails = new Set<string>();
    for (const m of messages) {
      if ((await this.deps.speakers.findByEmail(m.from.address)) !== null) {
        speakerEmails.add(m.from.address);
      }
    }
    const contactRoles = new Map<string, ContactRole>();
    for (const m of messages) {
      const c = await this.deps.contacts.findByAddress(m.from.address);
      if (c?.role) contactRoles.set(c.address, c.role);
    }
    return {
      messages,
      speakerEmails,
      contactRoles,
      documentShareSenders: this.deps.config.documentShareSenders,
      relaySenders: this.deps.config.relaySenders,
    };
  }

  // =============================================================================================
  // the human's decisions: candidates, admission, exclusion
  // =============================================================================================

  async listCandidates(): Promise<CandidateThread[]> {
    return await allPages((after) =>
      this.deps.candidates.findByState('pending', { limit: 200, ...(after ? { after } : {}) }),
    );
  }

  /** Promotes a thread to admission. The decision is stored in its own record. */
  async admit(threadId: string, by: string): Promise<void> {
    if ((await this.deps.excluded.findByThreadId(threadId))?.status === 'excluded') {
      throw new InboxInputError(`Thread ${threadId} is excluded: run include-thread first.`);
    }
    if ((await this.deps.admitted.findByThreadId(threadId)) === null) {
      await this.deps.admitted.insert({
        threadId,
        admittedAt: new Date().toISOString(),
        admittedBy: 'human',
      });
    }
    const candidate = await this.deps.candidates.findByThreadId(threadId);
    if (candidate) {
      await this.deps.candidates.updateWithRetry(candidate._id, () => ({
        state: 'admitted' as const,
        decidedAt: new Date().toISOString(),
        reason: `admitted by ${by}`,
      }));
    }
    this.deps.log('inbox admit', { by });
  }

  async dismiss(threadId: string, reason?: string): Promise<void> {
    const candidate = await this.deps.candidates.findByThreadId(threadId);
    if (!candidate)
      throw new InboxInputError(`No candidate thread ${threadId}: see "inbox candidates".`);
    await this.deps.candidates.updateWithRetry(candidate._id, () => ({
      state: 'dismissed' as const,
      decidedAt: new Date().toISOString(),
      ...(reason ? { reason } : {}),
    }));
  }

  /** Undoes a dismissal: the thread is a pending candidate again. */
  async undismiss(threadId: string): Promise<void> {
    const candidate = await this.deps.candidates.findByThreadId(threadId);
    if (candidate?.state !== 'dismissed')
      throw new InboxInputError(`Thread ${threadId} is not dismissed.`);
    await this.deps.candidates.updateWithRetry(candidate._id, () => ({
      state: 'pending' as const,
      decidedAt: new Date().toISOString(),
    }));
  }

  /** After this nothing further from the thread is fetched, stored or triaged, even if it is labelled. */
  async excludeThread(threadId: string, reason: string): Promise<void> {
    if (!reason.trim()) throw new InboxInputError('exclude-thread needs a reason');
    const existing = await this.deps.excluded.findByThreadId(threadId);
    const now = new Date().toISOString();
    if (!existing) {
      await this.deps.excluded.insert({ threadId, reason, excludedAt: now, status: 'excluded' });
      return;
    }
    await this.deps.excluded.updateWithRetry(existing._id, () => ({
      status: 'excluded' as const,
      reason,
      excludedAt: now,
    }));
  }

  /** Lifts an exclusion (a status; nothing is deleted). */
  async includeThread(threadId: string): Promise<void> {
    const existing = await this.deps.excluded.findByThreadId(threadId);
    if (existing?.status !== 'excluded')
      throw new InboxInputError(`Thread ${threadId} is not excluded.`);
    await this.deps.excluded.updateWithRetry(existing._id, () => ({
      status: 'lifted' as const,
      liftedAt: new Date().toISOString(),
    }));
  }

  // =============================================================================================
  // reading and linking
  // =============================================================================================

  async listMessages(limit = 50): Promise<InboundMessage[]> {
    return await this.deps.inbound.findRecent(limit);
  }

  async showMessage(id: string): Promise<InboundMessage | null> {
    return await this.deps.inbound.findById(id);
  }

  /** The raw body. Callers: this module and the inbox CLI, nothing else (source-scanned). */
  async getRawBody(id: string): Promise<string | null> {
    return await this.deps.inbound.getRawBody(id);
  }

  /**
   * A human links a message: `inbox link <id> --speaker <id> --event <id>`, or with `--event` alone to say which
   * event a message is about (rule 1 of the event rules: no rule ever overwrites it). Without a speaker nothing
   * about any speaker changes and no chase is paused.
   */
  async link(
    messageId: string,
    speakerId: string | undefined,
    eventId: string,
    options: { adoptAddress?: boolean } = {},
  ): Promise<InboundMessage & { adoptedAddress?: string }> {
    const message = await this.deps.inbound.findById(messageId);
    if (!message) throw new InboxInputError(`No inbound message ${messageId}`);
    if (speakerId === undefined) {
      if (options.adoptAddress) throw new InboxInputError('--adopt-address needs --speaker');
      const event = isEntityId(eventId) ? await this.deps.events.findById(eventId) : null;
      if (!event) throw new InboxInputError(`No event ${eventId}`);
      if (event.phase === 'cancelled')
        throw new InboxInputError(`Event ${eventId} is cancelled: nothing is linked to it`);
      const updated = await this.deps.inbound.update(messageId, {
        linkedEventId: event._id,
        eventLinkedBy: 'manual',
        eventLinkResult: 'linked',
        linkState: 'confirmed_by_human',
      });
      return updated ?? message;
    }
    const speaker = await this.deps.speakers.findById(speakerId);
    if (!speaker) throw new InboxInputError(`No speaker ${speakerId}`);
    if (!speaker.perEvent.some((p) => p.eventId.toLowerCase() === eventId.toLowerCase())) {
      throw new InboxInputError(`Speaker ${speakerId} has no pipeline entry for event ${eventId}`);
    }
    // Human-initiated only: without the flag nothing about the speaker's identity changes.
    const adoptedAddress = options.adoptAddress
      ? await this.adoptAddress(speaker, message.from.address, message._id)
      : undefined;
    const updated = await this.deps.inbound.update(messageId, {
      linkedSpeakerId: speakerId,
      linkedEventId: eventId,
      eventLinkedBy: 'manual',
      eventLinkResult: 'linked',
      linkState: 'confirmed_by_human',
    });
    await recordInbound(this.deps.speakers, speakerId, [eventId], message.receivedAt);
    await this.noteContact(message.from, { speakerId });
    return { ...(updated ?? message), ...(adoptedAddress ? { adoptedAddress } : {}) };
  }

  /**
   * Records the sender's address on the speaker (`inbox link --adopt-address`), as `adopted` from this message:
   * evidence, beside any `seeded` claim (EMAIL_SOURCES in speaker.schema.ts). The address is the message's parsed
   * From header, never anything a model wrote. Refused when the address is unknown or already belongs to another
   * speaker (the refusal says whether that one's is seeded or adopted). Returns the address when it was added;
   * nothing when the speaker already had it (its `adopted` provenance is still recorded).
   */
  private async adoptAddress(
    speaker: Speaker,
    raw: string,
    messageId: string,
  ): Promise<string | undefined> {
    if (raw === UNKNOWN_SENDER.address) {
      throw new InboxInputError('This message has no usable sender address to adopt.');
    }
    // Adopt-address keeps its rules (a real message's sender, reserved domains included); the shared check is
    // the same normalisation a seeded address gets.
    const check = checkSpeakerAddress(raw, { allowReserved: true });
    if (!check.ok) throw new InboxInputError(`Not adopted: the sender address ${check.why}.`);
    const address = check.address;
    const owner = await this.deps.speakers.findByEmail(address);
    if (owner && owner._id !== speaker._id) {
      const how = (owner.emailSources ?? [])
        .filter((e) => e.address === address)
        .map((e) => e.source)
        .join(' and ');
      throw new InboxInputError(
        `That address already belongs to another speaker (${owner._id}${how ? `, ${how}` : ''}): not adopted.`,
      );
    }
    const had = speaker.emails.includes(address);
    if (
      had &&
      (speaker.emailSources ?? []).some((e) => e.address === address && e.source === 'adopted')
    ) {
      return undefined;
    }
    const at = new Date().toISOString();
    await this.deps.speakers.updateWithRetry(speaker._id, (s) => ({
      emails: s.emails.includes(address) ? s.emails : [...s.emails, address],
      emailSources: [
        ...(s.emailSources ?? []),
        { address, source: 'adopted' as const, at, fromMessageId: messageId },
      ],
    }));
    return had ? undefined : address;
  }

  /** Re-runs triage for a message whose triage failed (and nothing else). */
  async retryTriage(messageId: string): Promise<InboundMessage> {
    const message = await this.deps.inbound.findById(messageId);
    if (!message) throw new InboxInputError(`No inbound message ${messageId}`);
    if (message.triageState === 'done')
      throw new InboxInputError('Triage already succeeded for this message.');
    if ((await this.deps.excluded.findByThreadId(message.threadId))?.status === 'excluded') {
      throw new InboxInputError(
        `Thread ${message.threadId} is excluded: nothing from it is triaged. Run include-thread first.`,
      );
    }
    const pending = await this.deps.inbound.update(messageId, { triageState: 'pending' });
    // Only this message: a retry does not re-triage everything else that happens to be pending.
    await this.triagePending(emptyReport(), [pending ?? message]);
    return (await this.deps.inbound.findById(messageId)) ?? message;
  }
}

interface PollCtx {
  labelId: string;
  candidateId: string;
  scope: Scope;
  report: PollReport;
  now: Date;
  dry: boolean;
  /** Gmail ids already handled in this poll: nothing is fetched or triaged twice. */
  seen: Set<string>;
}
