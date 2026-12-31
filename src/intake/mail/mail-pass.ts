import { newEntityId } from '../../domain/common.js';
import type { Event } from '../../domain/event.schema.js';
import type { MailFact, MailFactPatch, MailItem, MailSender } from '../../domain/mail.schema.js';
import type { Speaker } from '../../domain/speaker.schema.js';
import type { MailForPass } from '../../events/event-mail.js';
import { utcToLocal } from '../../events/local-time.js';
import type { Consumer, Want } from '../../events/readiness.js';
import { readMailFacts, type MailForFacts } from '../../events/suggest.js';
import type { LlmCallRecord } from '../../llm/model.types.js';
import type { StructuredCall } from '../../llm/structured.js';
import type { LedgerStore } from '../../record/ledger.js';
import { leaves } from '../../record/provenance.js';
import type { IntakeWorld, ProposalService } from '../proposal.service.js';
import {
  addressFacts,
  claimBehind,
  decide,
  fieldLabel,
  isRefusal,
  itemOf,
  parseFact,
  quoteLine,
  sameValue,
  senderLine,
  type Decision,
  type FactRefusal,
  type ParsedFact,
  type SpeakerOnEvent,
} from './facts.js';
import type { MailFactsRepository } from './facts.repository.js';
import { isLive } from './mail-proposal.js';

/**
 * M9: the mail pass. Mail becomes a producer into the SAME proposal queue as notes and receipts.
 *
 *  1. Which messages: linked to an event (M4d), from a person (not a machine notice, not a relay, not noise, not the
 *     organiser), about an event still ahead, and never read for facts before. Each is sent to the model ONCE.
 *  2. What comes back is checked verbatim and parsed in code (`readMailFacts`, `parseFact`) and stored as FACTS, keyed
 *     (event, field, subject, value): the same fact from two messages is one fact with two sources.
 *  3. The open mail proposal of each event is swept: items re-based on what the record holds now, or closed (already
 *     on the record, superseded by a newer source of the organiser's, lapsed because nothing waits any more).
 *  4. A fact is offered only where a consumer waits on its field (rule 1), and only if not declined (rule 4): on the
 *     event's one mail proposal (rule 2), with who said it (rule 3), at most `cap` new items per event per run.
 *
 * `mode: 'report'` runs every step against a copy: nothing is stored, nothing is marked read, nothing is queued.
 */

/** Bumped when the prompt changes; recorded on each message read, for the record. A read message is not read again. */
export const MAIL_FACTS_PROMPT = 1;
const MAX_MESSAGES_PER_CALL = 12;
const MAX_CHARS_PER_CALL = 20_000;

export type Exclusion =
  | 'machine notice'
  | 'relay'
  | 'noise'
  | 'your own address'
  | 'event passed or closed'
  | 'already read';

export interface MailPassDeps {
  world: IntakeWorld;
  reader: {
    linkedForPass(eventIds: readonly string[]): Promise<MailForPass[]>;
    markFactsRead(ids: readonly string[], at: string, prompt: number): Promise<void>;
    receivedAt(id: string): Promise<string | undefined>;
  };
  facts: MailFactsRepository;
  intake: Pick<ProposalService, 'offerMail' | 'reviseMail' | 'openMailFor' | 'label'>;
  ledger: Pick<LedgerStore, 'forEntity'>;
  call: StructuredCall;
  /** Senders on INBOX_RELAY_SENDERS: a person's message relayed by a platform. Excluded in M9 (decided 16 Dec). */
  relaySenders: readonly string[];
  /** The organiser's own addresses: their mail is their words, not a claim to confirm. */
  ownAddresses: readonly string[];
  /** New items per event per run (MAIL_ITEMS_PER_EVENT_PER_RUN). */
  cap: number;
  timeZone: string;
  now: () => Date;
  log: (line: string) => void;
}

export interface FactLine {
  display: string;
  replaces?: string;
  held?: string;
  sources: string[];
  sentence: string;
  /** The words of the sentence the value was parsed from: what the guard's clause is built around. */
  span: string;
}

export interface EventPassReport {
  eventId: string;
  label: string;
  /** The event is over (or closed): nothing waits; read only with includePast, for the report. */
  over: boolean;
  /** What an output not made yet reads. `current`: the record has it, and only mail that says otherwise matters. */
  waiting: { field: string; current?: string; consumers: Consumer[] }[];
  messagesRead: number;
  offered: FactLine[];
  overCap: FactLine[];
  dormant: (FactLine & { why: string })[];
  suppressed: (FactLine & { why: string })[];
  onRecord: FactLine[];
  declinedRepeat: FactLine[];
  refused: { field: string; why: string; sentence: string; from: string }[];
  lapsed: number;
  superseded: number;
  closedOnRecord: number;
  rebased: number;
}

export interface MailPassReport {
  mode: 'report' | 'live';
  events: EventPassReport[];
  excluded: Partial<Record<Exclusion, number>>;
  calls: LlmCallRecord[];
  /** A model call failed for an event: its messages stay unread, to be tried next run. */
  failures: { eventId: string; error: string }[];
  /** The proposals this run put in the queue (live only): one per event with something to offer. */
  proposals: string[];
}

interface Run {
  mode: 'report' | 'live';
  includePast: boolean;
  reread: boolean;
}

export class MailPass {
  constructor(private readonly d: MailPassDeps) {}

  private localDay(iso: string): string {
    return utcToLocal(iso, this.d.timeZone).day;
  }

  /** Why a message is not read, or undefined when it is. The event's state is decided by the caller. */
  exclusion(m: MailForPass): Exclusion | undefined {
    const addr = m.from.address.toLowerCase();
    if (this.d.ownAddresses.map((a) => a.toLowerCase()).includes(addr)) return 'your own address';
    if (m.contact?.role === 'noise') return 'noise';
    if (m.contact?.role === 'platform')
      return this.d.relaySenders.map((a) => a.toLowerCase()).includes(addr)
        ? 'relay'
        : 'machine notice';
    if (this.d.relaySenders.map((a) => a.toLowerCase()).includes(addr)) return 'relay';
    return undefined;
  }

  sender(m: MailForPass): MailSender {
    const domain = m.from.address.split('@')[1] ?? 'unknown';
    const display = (m.contact?.name ?? m.from.name ?? '').trim() || domain;
    return {
      display: display.slice(0, 120),
      ...(m.contact?.role ? { role: m.contact.role } : {}),
      ...(m.contact ? {} : { unknown: true as const }),
    };
  }

  async run(opts: Partial<Run> & { mode: Run['mode'] }): Promise<MailPassReport> {
    const run: Run = { includePast: false, reread: false, ...opts };
    const report: MailPassReport = {
      mode: run.mode,
      events: [],
      excluded: {},
      calls: [],
      failures: [],
      proposals: [],
    };
    const exclude = (why: Exclusion): void => {
      report.excluded[why] = (report.excluded[why] ?? 0) + 1;
    };
    const events = (await this.d.world.events()).filter((e) => e.phase !== 'cancelled');
    const orgs = await this.d.world.organisations();
    const speakers = await this.d.world.speakers();
    const mail = await this.d.reader.linkedForPass(events.map((e) => e._id));

    for (const event of events) {
      const wants = await this.d.world.wants(event);
      const over = wants.every((w) => w.consumers.length === 0) && this.isOver(event);
      const er: EventPassReport = {
        eventId: event._id,
        label: this.d.intake.label(event),
        over,
        waiting: wants
          .filter((w) => w.consumers.length > 0)
          .map((w) => ({
            field: this.wantLabel(w, speakers),
            ...(w.current !== undefined ? { current: w.current } : {}),
            consumers: w.consumers,
          })),
        messagesRead: 0,
        offered: [],
        overCap: [],
        dormant: [],
        suppressed: [],
        onRecord: [],
        declinedRepeat: [],
        refused: [],
        lapsed: 0,
        superseded: 0,
        closedOnRecord: 0,
        rebased: 0,
      };
      const book = new FactBook(this.d.facts, run.mode, await this.d.facts.forEvent(event._id));

      // ---- 1. read new mail, once ----
      const mine = mail.filter((m) => m.eventId === event._id);
      const toRead: MailForPass[] = [];
      for (const m of mine) {
        const why = this.exclusion(m);
        if (why) exclude(why);
        else if (over && !run.includePast) exclude('event passed or closed');
        else if (m.factsReadAt && !run.reread) exclude('already read');
        else toRead.push(m);
      }
      const onEvent = this.speakersOn(event, speakers);
      for (const batch of batches(toRead)) {
        try {
          const forModel: MailForFacts[] = batch.map((m) => ({
            id: m.id,
            subject: m.subject,
            receivedAt: m.receivedAt,
            text: m.text,
            fromLabel: senderLabel(this.sender(m)),
          }));
          const r = await readMailFacts(
            this.d.call,
            {
              title: event.title,
              ...(event.date ? { day: this.localDay(event.date) } : {}),
            },
            forModel,
            onEvent.map((s) => s.name),
          );
          report.calls.push(...r.calls);
          er.messagesRead += batch.length;
          for (const x of r.refused)
            er.refused.push({
              field: x.field,
              why: x.reason,
              sentence: x.sentence ?? '(not verbatim in the message: not shown)',
              from: '',
            });
          for (const read of r.facts) {
            const m = batch.find((b) => b.id === read.mail.id);
            if (!m) continue;
            const parsed = parseFact(read, {
              speakers: onEvent,
              sender: this.sender(m),
              fromAddress: m.from.address,
            });
            if (isRefusal(parsed)) {
              er.refused.push(refusalLine(parsed, this.sender(m)));
              continue;
            }
            const fact = await book.add(event._id, parsed, this.d.now());
            if (fact.state === 'declined') er.declinedRepeat.push(this.line(fact, undefined));
          }
          // Addresses: read in code at ingestion (the model saw [address]); a fact only from a venue contact.
          for (const m of batch)
            for (const parsed of addressFacts(m, this.sender(m))) {
              if (isRefusal(parsed)) {
                er.refused.push(refusalLine(parsed, this.sender(m)));
                continue;
              }
              const fact = await book.add(event._id, parsed, this.d.now());
              if (fact.state === 'declined') er.declinedRepeat.push(this.line(fact, undefined));
            }
          if (run.mode === 'live')
            await this.d.reader.markFactsRead(
              batch.map((m) => m.id),
              this.d.now().toISOString(),
              MAIL_FACTS_PROMPT,
            );
        } catch (err) {
          const error = err instanceof Error ? `${err.name}: ${err.message}` : 'error';
          report.failures.push({ eventId: event._id, error });
          this.d.log(
            `mail pass: reading mail for ${event._id} failed: ${err instanceof Error ? err.name : 'error'}`,
          );
        }
      }

      // ---- 2. the open proposal, swept against the record as it is now ----
      const venue = event.venueOrganisationId
        ? (orgs.find((o) => o._id === event.venueOrganisationId) ?? null)
        : null;
      const decideFor = async (fact: MailFact): Promise<Decision> => {
        const want = wants.find(
          (w) => w.key === fact.field && (w.subjectId ?? '') === (fact.subjectId ?? ''),
        );
        const claim =
          want?.current !== undefined && want.path
            ? await claimBehind(
                want.path,
                await this.d.ledger.forEntity(
                  want.on === 'organisation' ? 'organisation' : 'event',
                  want.on === 'organisation' && venue ? venue._id : event._id,
                  want.on === 'organisation' && venue ? venue.version : event.version,
                ),
                leaves(want.on === 'organisation' ? venue : event),
                want.key === 'capacity' ? event.capacity?.source : undefined,
                (id) => this.d.reader.receivedAt(id),
              )
            : ({ kind: 'none' } as const);
        return decide(fact, want, claim);
      };
      const open = run.mode === 'live' ? await this.d.intake.openMailFor(event._id) : null;
      if (open && open.payload.kind === 'mail') {
        let changed = false;
        const items: MailItem[] = [];
        for (const item of open.payload.items) {
          const fact = book.get(item.factId);
          if (!isLive(item) || !fact) {
            items.push(item);
            continue;
          }
          const d = await decideFor(fact);
          const sources = fact.sources;
          if (d.offer) {
            const replaces = d.replaces;
            const rebased = replaces !== item.replaces || sources.length !== item.sources.length;
            if (rebased) {
              changed = true;
              if (replaces !== item.replaces) er.rebased++;
            }
            const { replaces: _r, ...rest } = item;
            items.push({ ...rest, sources, basis: d.basis, ...(replaces ? { replaces } : {}) });
            continue;
          }
          changed = true;
          const closed: MailItem['closed'] =
            d.why === 'on_record'
              ? 'on_record'
              : d.why === 'nothing_waits'
                ? 'lapsed'
                : 'superseded';
          if (closed === 'lapsed') er.lapsed++;
          else if (closed === 'superseded') er.superseded++;
          else er.closedOnRecord++;
          items.push({ ...item, closed, closedWhy: d.detail });
          await book.set(fact, {
            state: closed === 'on_record' ? 'on_record' : closed,
            history: [
              ...fact.history,
              { at: this.d.now().toISOString(), what: `${closed}: ${d.detail}` },
            ],
          });
        }
        if (changed) {
          const why = [
            er.lapsed ? `${String(er.lapsed)} lapsed` : '',
            er.superseded ? `${String(er.superseded)} superseded` : '',
            er.closedOnRecord ? `${String(er.closedOnRecord)} already on the record` : '',
            er.rebased ? `${String(er.rebased)} re-based on the record as it is now` : '',
          ]
            .filter(Boolean)
            .join(', ');
          await this.d.intake.reviseMail(open, items, why || 'sources added');
        }
      }

      // ---- 3. offer what is wanted, at most `cap` new items ----
      const candidates: { fact: MailFact; d: Extract<Decision, { offer: true }> }[] = [];
      for (const fact of book.all()) {
        if (!['dormant', 'waiting'].includes(fact.state)) continue;
        const d = await decideFor(fact);
        if (d.offer) {
          candidates.push({ fact, d });
          continue;
        }
        const line = this.line(fact, undefined);
        if (d.why === 'on_record') {
          er.onRecord.push(line);
          await book.set(fact, { state: 'on_record' });
        } else if (d.why === 'suppressed' || d.why === 'not_contradicted')
          er.suppressed.push({ ...line, why: d.detail });
        else er.dormant.push({ ...line, why: d.detail });
        if (fact.state === 'waiting' && d.why !== 'on_record')
          await book.set(fact, { state: 'dormant' });
      }
      const weight = (f: MailFact): number =>
        wants.find((w) => w.key === f.field && (w.subjectId ?? '') === (f.subjectId ?? ''))
          ?.consumers.length ?? 0;
      candidates.sort(
        (a, b) =>
          weight(b.fact) - weight(a.fact) ||
          (a.fact.sources[0]?.receivedAt ?? '').localeCompare(b.fact.sources[0]?.receivedAt ?? ''),
      );
      const now = candidates.slice(0, this.d.cap);
      const later = candidates.slice(this.d.cap);
      for (const c of later) {
        er.overCap.push(this.line(c.fact, c.d.replaces));
        await book.set(c.fact, { state: 'waiting' });
      }
      const items = now.map((c) => itemOf(c.fact, c.d, orgs));
      for (const c of now) er.offered.push(this.line(c.fact, c.d.replaces));
      if (run.mode === 'live' && items.length > 0) {
        const lapsesAfter = event.date ? this.localDay(event.date) : undefined;
        const p = await this.d.intake.offerMail(event, items, lapsesAfter);
        if (p) report.proposals.push(p._id);
        if (p)
          for (const c of now)
            await book.set(c.fact, {
              state: 'proposed',
              proposalId: p._id,
              history: [
                ...c.fact.history,
                { at: this.d.now().toISOString(), what: `proposed (proposal ${p._id})` },
              ],
            });
      }
      if (
        er.messagesRead > 0 ||
        er.offered.length > 0 ||
        er.waiting.length > 0 ||
        er.lapsed + er.superseded + er.closedOnRecord > 0 ||
        mine.length > 0
      )
        report.events.push(er);
    }
    return report;
  }

  private isOver(e: Event): boolean {
    if (e.phase === 'done' || e.phase === 'cancelled') return true;
    return (
      e.date !== undefined && this.localDay(e.date) < this.localDay(this.d.now().toISOString())
    );
  }

  private speakersOn(e: Event, all: readonly Speaker[]): SpeakerOnEvent[] {
    return (e.speakers ?? []).flatMap((t) => {
      const s = all.find((x) => x._id.toLowerCase() === t.speakerId.toLowerCase());
      if (!s) return [];
      const status = s.perEvent.find(
        (p) => p.eventId.toLowerCase() === e._id.toLowerCase(),
      )?.status;
      return [
        {
          id: s._id.toLowerCase(),
          name: s.name,
          addresses: s.emails.map((x) => x.toLowerCase()),
          ...(status ? { status } : {}),
        },
      ];
    });
  }

  private wantLabel(w: Want, speakers: readonly Speaker[]): string {
    const who = w.subjectId
      ? speakers.find((s) => s._id.toLowerCase() === w.subjectId)?.name
      : undefined;
    return `${who ? `${who}: ` : ''}${fieldLabel(w.key)}`;
  }

  private line(f: MailFact, replaces: string | undefined): FactLine {
    const [first, ...rest] = f.sources;
    const held = f.sources.find((s) => s.heldFor)?.heldFor;
    return {
      display: f.display,
      ...(replaces ? { replaces } : {}),
      ...(held ? { held } : {}),
      sources: [first, ...rest].filter((s) => s !== undefined).map(senderLine),
      sentence: first ? quoteLine(first) : '',
      span: first?.span ?? '',
    };
  }
}

function senderLabel(s: MailSender): string {
  return `${s.display}${s.role ? ` (${s.role})` : ''}${s.unknown ? ' (not a stored contact)' : ''}`;
}

function refusalLine(r: FactRefusal, s: MailSender): EventPassReport['refused'][number] {
  return { field: fieldLabel(r.field), why: r.why, sentence: r.sentence, from: senderLabel(s) };
}

/** At most 12 messages and 20,000 characters per call; a larger batch is split. */
export function batches(ms: readonly MailForPass[]): MailForPass[][] {
  const out: MailForPass[][] = [];
  let cur: MailForPass[] = [];
  let chars = 0;
  for (const m of ms) {
    const size = m.text.length + m.subject.length;
    if (
      cur.length > 0 &&
      (cur.length >= MAX_MESSAGES_PER_CALL || chars + size > MAX_CHARS_PER_CALL)
    ) {
      out.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(m);
    chars += size;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

/**
 * The facts of one event, read once per run. Live, every change is stored as it is made; in a report, the same
 * changes are kept in memory only, so the report runs the very code the live pass runs and stores nothing.
 */
class FactBook {
  private readonly facts: MailFact[];
  constructor(
    private readonly repo: MailFactsRepository,
    private readonly mode: 'report' | 'live',
    stored: MailFact[],
  ) {
    this.facts = stored;
  }

  all(): MailFact[] {
    return [...this.facts];
  }

  get(id: string): MailFact | undefined {
    return this.facts.find((f) => f._id === id);
  }

  /** A parsed fact: merged into the fact with the same key (one more source), or a new dormant fact. */
  async add(eventId: string, p: ParsedFact, now: Date): Promise<MailFact> {
    const same = this.facts.find(
      (f) =>
        f.field === p.field &&
        (f.subjectId ?? '') === (p.subjectId ?? '') &&
        sameValue(p.field, f.value, p.value),
    );
    const at = now.toISOString();
    if (same) {
      if (same.sources.some((s) => s.messageId === p.source.messageId)) return same;
      return await this.set(same, {
        sources: [...same.sources, p.source].slice(0, 20),
        history: [
          ...same.history,
          { at, what: `also said in message ${p.source.messageId}` },
        ].slice(-50),
      });
    }
    const input = {
      eventId,
      field: p.field,
      ...(p.subjectId ? { subjectId: p.subjectId } : {}),
      value: p.value,
      display: p.display,
      ...(p.alternatives ? { alternatives: p.alternatives } : {}),
      sources: [p.source],
      state: 'dormant' as const,
      history: [{ at, what: `read from message ${p.source.messageId}` }],
    };
    const fact: MailFact =
      this.mode === 'live'
        ? await this.repo.insert(input)
        : { ...input, _id: newEntityId(), version: 1, createdAt: at, updatedAt: at };
    this.facts.push(fact);
    return fact;
  }

  async set(f: MailFact, patch: MailFactPatch): Promise<MailFact> {
    const next: MailFact =
      this.mode === 'live'
        ? ((await this.repo.updateWithRetry(f._id, () => patch)) ?? f)
        : {
            ...f,
            ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
          };
    const i = this.facts.findIndex((x) => x._id === f._id);
    if (i >= 0) this.facts[i] = next;
    return next;
  }
}
