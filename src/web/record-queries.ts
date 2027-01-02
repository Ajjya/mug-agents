import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Event, ExpenseLine, FieldSource } from '../domain/event.schema.js';
import type { Organisation } from '../domain/organisation.schema.js';
import { isSettled, type Proposal } from '../domain/proposal.schema.js';
import { centsToText, expenseTotals } from '../events/expense-rules.js';
import {
  allOrphans,
  inboxOwners,
  insideEventFolder,
  servableOrphan,
  type Orphan,
  receiptsState,
} from '../events/receipt-files.js';
import {
  closedText,
  isOver,
  readiness,
  renderReadiness,
  type Readiness,
} from '../events/readiness.js';
import { postFacts, runOfShowLines } from '../events/listing-facts.js';
import { postExamples, type PostExamples } from '../events/post-examples.js';
import { reportState } from '../events/expense-guards.js';
import { comparedWith, isNew, workList, type WorkLine } from '../events/work-list.js';
import { readDailyState } from '../intake/daily-supervisor.js';
import type { EventSlides } from '../deck/deck-slides.js';
import { utcToLocal, weekdayName } from '../events/local-time.js';
import {
  activationForm,
  activeTalks,
  cityOf,
  isConfirmed,
  personName,
  registrationLink,
  renderBrief,
  segmentLine,
  speakerName,
  statusFor,
  type RecordContext,
} from '../events/record-view.js';
import type { ProposalsRepository } from '../intake/proposals.repository.js';
import type { LedgerEntry, LedgerStore } from '../record/ledger.js';
import { leaves, type WriteSource } from '../record/provenance.js';
import { coHostPath, perCoHost } from '../record/provenance.js';

/**
 * M7: the page's reading of the record. Reads only: there is no write here, and nothing under src/web may import a
 * repository's write path (test/unit/web-boundary.test.ts). Every value is shown with where it came from, as the
 * ledger recorded it at write time; a value with no recorded source is returned with `source: null`, and the page
 * marks it.
 */

interface SourceView {
  /** `config`: no record holds it; it is the setting for every event. */
  kind: WriteSource['kind'] | FieldSource['kind'] | 'config';
  /** A short tag beside the value: "note 3 Dec", "mail · Ana Silva · 12 Nov", "receipt", "typed". */
  tag: string;
  /** The longer account, on hover: the words written, the sentence, the command. */
  detail: string;
  /** The words of the note or the sentence of the mail that hold the value, exactly. */
  quote?: string;
  /** The note it came from, when there is one (the feed links to it). */
  proposalId?: string;
  /** The receipt it came from: the expense line that opens it. */
  receiptLine?: number;
  /** When it was written into the record. */
  writtenAt?: string;
  /** The record version the write produced. */
  version?: number;
}

interface ValueRow {
  path: string;
  label: string;
  /** The value as shown; null when the field is empty. */
  display: string | null;
  source: SourceView | null;
  /**
   * M8: what a write took off here, newest first: "removed 16 Dec by a note: "dropped out" (was: Basil Smith)". An
   * empty value a note removed shows this instead of a bare "(empty)"; a list shows the items it lost.
   */
  removed?: string[];
}

interface Group {
  title: string;
  rows: ValueRow[];
}

interface RecordDeps {
  events: { findById(id: string): Promise<Event | null>; list(): Promise<Event[]> };
  /** The record context the views need (venue, co-hosts, speakers, contacts), as the CLI loads it. */
  context: (e: Event) => Promise<RecordContext>;
  organisation: (id: string) => Promise<Organisation | null>;
  ledger: LedgerStore;
  proposals: ProposalsRepository;
  /** A linked mail message: its sender and date, for a mail source. */
  message: (id: string) => Promise<{ from: string; receivedAt: string } | null>;
  /** An M6 Telegram note by id: its text and when it was written. */
  legacyNote: (id: string) => Promise<{ text: string; receivedAt: string } | null>;
  /** The event's slide images, drawn from its deck as it is now. */
  slides: (ctx: RecordContext) => Promise<EventSlides>;
  timeZone: string;
  now: () => Date;
  root: string;
}

const short = (iso: string, tz: string): string => {
  const d = utcToLocal(iso, tz).day;
  return new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
};

export class RecordQueries {
  constructor(private readonly d: RecordDeps) {}

  // ---- 1. events --------------------------------------------------------------------------------------

  async events(): Promise<
    {
      id: string;
      title: string;
      date: string | null;
      localDay: string | null;
      phase: string;
      city: string | null;
      coHosts: string[];
      readiness: Record<Readiness['state'], number>;
      cancelled: boolean;
      closed: boolean;
    }[]
  > {
    const all = await this.d.events.list();
    const rows = [];
    for (const e of all) {
      const ctx = await this.d.context(e);
      const list = readiness(ctx, this.d.now(), receiptsState(e._id, this.d.root));
      const count = (s: Readiness['state']) => list.filter((r) => r.state === s).length;
      rows.push({
        id: e._id,
        title: e.title,
        date: e.date ?? null,
        localDay: e.date ? utcToLocal(e.date, this.d.timeZone).day : null,
        phase: e.phase,
        city: cityOf(ctx) ?? null,
        coHosts: ctx.coHosts.map((o) => o.name),
        readiness: {
          blocked: count('blocked'),
          ready: count('ready'),
          produced: count('produced'),
          outdated: count('outdated'),
          live: count('live'),
          done: count('done'),
        },
        cancelled: e.phase === 'cancelled',
        closed: e.closedAt !== undefined,
      });
    }
    // Newest first; an event with no date yet is at the end.
    return rows.sort(
      (a, b) => (b.date ?? '').localeCompare(a.date ?? '') || (a.date ? -1 : b.date ? 1 : 0),
    );
  }

  // ---- 2. one event, every value with its source -----------------------------------------------------

  async event(id: string): Promise<{
    id: string;
    title: string;
    phase: string;
    closed: boolean;
    version: number;
    groups: Group[];
    unsourced: number;
  } | null> {
    const e = await this.d.events.findById(id);
    if (!e) return null;
    const ctx = await this.d.context(e);
    const eventLedger = (await this.d.ledger.forEntity('event', e._id, e.version)).map((x) => ({
      ...x,
      changes: perCoHost(x.changes),
    }));
    const venueLedger = ctx.venue
      ? await this.d.ledger.forEntity('organisation', ctx.venue._id, ctx.venue.version)
      : [];
    const current = leaves(e);
    const venueLeaves = ctx.venue ? leaves(ctx.venue) : new Map<string, unknown>();
    const tz = this.d.timeZone;

    const sourceOf = async (
      path: string,
      ledger: LedgerEntry[],
      now: Map<string, unknown>,
      stored?: FieldSource,
    ): Promise<SourceView | null> => {
      // The newest recorded change of this path (or of a path under it) whose value is the one there now.
      const under = [...now.keys()].filter((k) => k === path || k.startsWith(`${path}.`));
      for (let i = ledger.length - 1; i >= 0; i--) {
        const entry = ledger[i];
        if (!entry) continue;
        const change = entry.changes.find((c) => c.path === path || c.path.startsWith(`${path}.`));
        if (!change) continue;
        const stillThere = under.every((k) => {
          const c = entry.changes.find((x) => x.path === k);
          return c === undefined || isDeepStrictEqual(c.after, now.get(k));
        });
        if (!stillThere) return stored ? await this.storedSource(stored) : null;
        return {
          ...(await this.describe(change.source, e)),
          writtenAt: entry.at,
          version: entry.versionAfter,
        };
      }
      // Recorded on the value itself at write time (M5/M6: capacity, contact details): shown as it is.
      return stored ? await this.storedSource(stored) : null;
    };

    const row = async (
      path: string,
      label: string,
      display: string | null | undefined,
      opts: { ledger?: LedgerEntry[]; now?: Map<string, unknown>; stored?: FieldSource } = {},
    ): Promise<ValueRow> => ({
      path,
      label,
      display: display ?? null,
      source:
        display === null || display === undefined
          ? null
          : await sourceOf(path, opts.ledger ?? eventLedger, opts.now ?? current, opts.stored),
    });

    const day = e.date ? utcToLocal(e.date, tz).day : undefined;
    const theEvent: ValueRow[] = [
      await row('title', 'Title', e.title),
      await row('theme', 'Theme', e.theme),
      await row('phase', 'Phase', e.phase),
      // Nothing to fill in while it is open.
      ...(e.closedAt ? [await row('closedAt', 'Closed', utcToLocal(e.closedAt, tz).day)] : []),
      await row('date', 'Date', day ? `${day} (${weekdayName(day)})` : null),
      await row('startTime', 'Starts', e.startTime),
      await row('endTime', 'Ends', e.endTime),
      !e.city && ctx.defaultCity
        ? {
            path: 'city',
            label: 'City',
            display: ctx.defaultCity,
            source: {
              kind: 'config',
              tag: 'config',
              detail: 'EVENT_CITY: the city of every event that names none',
            },
          }
        : await row('city', 'City', e.city),
      await row(
        'capacity',
        'Capacity',
        e.capacity ? String(e.capacity.value) : null,
        e.capacity?.source ? { stored: e.capacity.source } : {},
      ),
      // One row each: why THIS group is a co-host.
      ...(await Promise.all(ctx.coHosts.map((o) => row(coHostPath(o._id), 'Co-host', o.name)))),
      await row('meetupUrl', 'Meetup', e.meetupUrl),
      await row(
        'aliases',
        'Aliases (mail subjects)',
        e.aliases?.length ? e.aliases.join(', ') : null,
      ),
      await row('notes', 'Notes', e.notes),
    ];
    for (const [i, c] of (e.contactDetails ?? []).entries())
      theEvent.push(
        await row(
          `contactDetails.${String(i)}`,
          c.kind === 'email' ? 'Email' : 'Phone',
          `${c.value}${c.about ? ` (${c.about})` : ''}`,
          {
            stored: c.source,
          },
        ),
      );

    const venue: ValueRow[] = [
      await row('venue.mode', 'Mode', e.venue?.mode),
      await row('venueOrganisationId', 'Venue', ctx.venue?.name),
    ];
    if (ctx.venue) {
      const v = { ledger: venueLedger, now: venueLeaves };
      venue.push(await row('address', 'Address (on the venue)', ctx.venue.address, v));
      venue.push(
        await row(
          'contacts',
          'Contacts at the venue (on the venue)',
          ctx.venue.contacts.length > 0
            ? ctx.venue.contacts.map((c) => `${c.name}${c.role ? ` (${c.role})` : ''}`).join(', ')
            : null,
          v,
        ),
      );
    }
    venue.push(
      await row(
        'venue.contactId',
        'Venue contact',
        e.venue?.contactId ? personName(ctx, { contactId: e.venue.contactId }) : null,
      ),
    );
    venue.push(await row('venue.arrivalTime', 'Arrival', e.venue?.arrivalTime));

    const l = e.listing ?? {};
    const yesNo = (b: boolean | undefined) => (b === undefined ? null : b ? 'yes' : 'no');
    const listing: ValueRow[] = [
      await row('listing.headline', 'Headline', l.headline),
      await row('listing.description', 'Description', l.description),
      await row('listing.outro', 'Closing text', l.outro),
      await row('listing.free', 'Free', yesNo(l.free)),
      await row('listing.foodProvided', 'Food provided', yesNo(l.foodProvided)),
      await row(
        'listing.registrationRestricted',
        'Registration only',
        yesNo(l.registrationRestricted),
      ),
      await row('listing.registrationNotice', 'Registration notice', l.registrationNotice),
      await row('listing.registrationUrl', 'Registration link', l.registrationUrl),
      await row('listing.speakerFormUrl', 'Speaker form', l.speakerFormUrl),
      await row('listing.communityPageUrl', 'Community page', l.communityPageUrl),
    ];

    const talks: ValueRow[] = [];
    for (const t of e.speakers ?? []) {
      const k = `speakers.${t.speakerId.toLowerCase()}`;
      const who = speakerName(ctx, t.speakerId);
      const status = statusFor(ctx.speakers.get(t.speakerId.toLowerCase()), e._id);
      talks.push(
        await row(
          `${k}.speakerId`,
          'Speaker',
          `${who}${isConfirmed(ctx, t) ? ' (confirmed)' : status ? ` (${status})` : ''}`,
        ),
      );
      talks.push(await row(`${k}.affiliation`, `${who}: affiliation`, t.affiliation));
      talks.push(await row(`${k}.title`, `${who}: title`, t.title));
      if (t.displayTitle)
        talks.push(await row(`${k}.displayTitle`, `${who}: title on the slide`, t.displayTitle));
      talks.push(await row(`${k}.language`, `${who}: language`, t.language));
      talks.push(
        await row(
          `${k}.durationMinutes`,
          `${who}: length`,
          t.durationMinutes !== undefined ? `${String(t.durationMinutes)} minutes` : null,
        ),
      );
      talks.push(await row(`${k}.abstract`, `${who}: abstract`, t.abstract));
      talks.push(await row(`${k}.aboutTheAuthor`, `${who}: about the author`, t.aboutTheAuthor));
      talks.push(
        await row(
          `${k}.photo`,
          `${who}: photo`,
          t.photo ? `${t.photo.path} (${t.photo.source})` : null,
        ),
      );
      talks.push(await row(`${k}.deck`, `${who}: deck`, t.deck?.path));
    }

    const runOfShow: ValueRow[] = [];
    for (const [i, r] of (e.runOfShow ?? []).entries())
      runOfShow.push(await row(`runOfShow.${String(i)}`, `${String(i + 1)}.`, segmentLine(ctx, r)));

    const o = e.outcome;
    const outcome: ValueRow[] = [
      await row('outcome.attendance', 'Attendance', o ? String(o.attendance) : null),
      await row('outcome.wentWell', 'Went well', o?.wentWell || null),
      await row('outcome.wentBadly', 'Went badly', o?.wentBadly || null),
    ];

    // ---- M8: what a write took off, shown where it was ----
    const orgName = async (id: unknown): Promise<string> =>
      typeof id === 'string' ? ((await this.d.organisation(id))?.name ?? id) : String(id);
    const removal = (at: string, s: WriteSource, was: string): string =>
      `removed ${short(at, tz)} ${s.kind === 'note' ? `by a note: "${s.quote}"` : `(${sourceLine(s)})`} (was: ${was})`;
    const asText = (v: unknown): string =>
      typeof v === 'string' || typeof v === 'number' ? String(v) : '?';
    const emptied = async (
      path: string,
      was: (before: Map<string, unknown>) => string | Promise<string>,
    ): Promise<string[]> => {
      // The newest change of this path, when it took the value off (a before, no after).
      for (let i = eventLedger.length - 1; i >= 0; i--) {
        const entry = eventLedger[i];
        const under = entry?.changes.filter(
          (c) => c.path === path || c.path.startsWith(`${path}.`),
        );
        if (!entry || !under || under.length === 0) continue;
        if (under.some((c) => c.after !== undefined)) return [];
        const first = under[0];
        if (!first) return [];
        const before = new Map(under.map((c) => [c.path, c.before]));
        return [removal(entry.at, first.source, await was(before))];
      }
      return [];
    };
    const mark = async (
      rows: ValueRow[],
      path: string,
      was: (before: Map<string, unknown>) => string | Promise<string>,
    ): Promise<void> => {
      const r = rows.find((x) => x.path === path);
      if (!r || r.display !== null) return;
      const removed = await emptied(path, was);
      if (removed.length > 0) r.removed = removed;
    };
    await mark(
      venue,
      'venueOrganisationId',
      async (b) => await orgName(b.get('venueOrganisationId')),
    );
    await mark(theEvent, 'capacity', (b) => asText(b.get('capacity.value')));
    await mark(venue, 'venue.contactId', (b) => {
      const id = b.get('venue.contactId');
      return typeof id === 'string' ? personName(ctx, { contactId: id }) : '?';
    });
    await mark(venue, 'venue.arrivalTime', (b) => asText(b.get('venue.arrivalTime')));
    // A co-host taken off: a row of its own, with the newest write that took it off.
    const hostRows = theEvent.filter((r) => r.path.startsWith(coHostPath('')));
    const seen = new Set(hostRows.map((r) => r.path));
    const gone: ValueRow[] = [];
    for (const entry of [...eventLedger].reverse())
      for (const c of entry.changes) {
        if (!c.path.startsWith(coHostPath('')) || c.after !== undefined || seen.has(c.path))
          continue;
        seen.add(c.path);
        gone.push({
          path: c.path,
          label: 'Co-host',
          display: null,
          source: null,
          removed: [removal(entry.at, c.source, await orgName(c.before))],
        });
      }
    const at = theEvent.findIndex((r) => r.path === 'meetupUrl');
    const none = hostRows.length + gone.length === 0;
    theEvent.splice(
      at,
      0,
      ...gone,
      ...(none ? [await row('coHostOrganisationIds', 'Co-hosts', null)] : []),
    );
    // A speaker declined: their status change, from the speaker's own ledger.
    for (const t of e.speakers ?? []) {
      const sp = ctx.speakers.get(t.speakerId.toLowerCase());
      const idx = sp?.perEvent.findIndex((p) => p.eventId.toLowerCase() === e._id.toLowerCase());
      if (!sp || idx === undefined || idx < 0 || sp.perEvent[idx]?.status !== 'declined') continue;
      const row = talks.find((r) => r.path === `speakers.${t.speakerId.toLowerCase()}.speakerId`);
      const entries = await this.d.ledger.forEntity('speaker', sp._id, sp.version);
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        const c = entry?.changes.find(
          (x) => x.path === `perEvent.${String(idx)}.status` && x.after === 'declined',
        );
        if (!entry || !c) continue;
        if (row)
          row.removed = [
            `declined ${short(entry.at, tz)} ${c.source.kind === 'note' ? `by a note: "${c.source.quote}"` : `(${sourceLine(c.source)})`} (was: ${typeof c.before === 'string' ? c.before : 'no status'}); left out of everything published`,
          ];
        break;
      }
    }

    const groups: Group[] = [
      { title: 'The event', rows: theEvent },
      { title: 'The venue', rows: venue },
      { title: 'The listing', rows: listing },
      { title: 'Speakers and their talks', rows: talks },
      { title: 'Run of show', rows: runOfShow },
      { title: 'Outcome', rows: outcome },
    ];
    const unsourced = groups
      .flatMap((g) => g.rows)
      .filter((r) => r.display !== null && r.source === null).length;
    return {
      id: e._id,
      title: e.title,
      phase: e.phase,
      closed: e.closedAt !== undefined,
      version: e.version,
      groups,
      unsourced,
    };
  }

  /** A source recorded on the value itself (M5/M6), described the same way. */
  private async storedSource(s: FieldSource): Promise<SourceView | null> {
    switch (s.kind) {
      case 'mail':
        return s.messageId && s.quote ? await this.mailSource(s.messageId, s.quote) : null;
      case 'paste':
        return {
          kind: 'paste',
          tag: 'pasted text',
          detail: `From text you pasted: "${s.quote ?? ''}"`,
          ...(s.quote ? { quote: s.quote } : {}),
        };
      case 'organiser':
        return {
          kind: 'organiser',
          tag: 'typed by you',
          detail: s.note ? `You: ${s.note}` : 'You typed it',
        };
      case 'planner_brief':
        return {
          kind: 'planner_brief',
          tag: 'planner estimate',
          detail: "The planner brief's expected attendees: an estimate",
        };
      case 'telegram':
        return s.noteId && s.quote ? await this.legacyNoteSource(s.noteId, s.quote) : null;
      case 'note':
        return s.proposalId && s.quote ? await this.noteSource(s.proposalId, s.quote) : null;
    }
  }

  private async describe(s: WriteSource, e: Event): Promise<SourceView> {
    switch (s.kind) {
      case 'note':
        return await this.noteSource(s.proposalId, s.quote);
      case 'telegram':
        return await this.legacyNoteSource(s.noteId, s.quote);
      case 'mail':
        return await this.mailSource(s.messageId, s.quote);
      case 'receipt': {
        const n = (e.expenses ?? []).findIndex((l) => l.receipt?.path === s.path);
        return {
          kind: 'receipt',
          tag: 'receipt',
          detail: s.path.replace(/^.*\//, ''),
          ...(n >= 0 ? { receiptLine: n + 1 } : {}),
        };
      }
      case 'paste':
        return {
          kind: 'paste',
          tag: 'pasted text',
          detail: `From text you pasted: "${s.quote}"`,
          quote: s.quote,
        };
      case 'typed':
        return { kind: 'typed', tag: 'typed by you', detail: s.command };
      case 'import':
        return {
          kind: 'import',
          tag: `import${s.paragraph !== undefined ? ` · para ${String(s.paragraph + 1)}` : ''}`,
          detail: `${s.file}${s.line ? `: "${s.line}"` : ''}`,
          ...(s.line ? { quote: s.line } : {}),
        };
      case 'planner_brief':
        return {
          kind: 'planner_brief',
          tag: 'planner estimate',
          detail: "The planner brief's expected attendees: an estimate",
        };
      case 'agent':
        return { kind: 'agent', tag: s.name, detail: `Written by ${s.name}` };
      case 'seed':
        return { kind: 'seed', tag: 'seed file', detail: s.file };
    }
  }

  private async noteSource(proposalId: string, quote: string): Promise<SourceView> {
    const p = await this.d.proposals.findById(proposalId);
    const text = p?.payload.kind === 'note' ? p.payload.text : undefined;
    const at = p?.payload.receivedAt;
    const surface = p?.origin.surface === 'web' ? 'on the page' : 'on Telegram';
    return {
      kind: 'note',
      tag: `note ${at ? short(at, this.d.timeZone) : ''}`.trim(),
      detail: text
        ? `Your note ${surface}${at ? `, ${at.slice(0, 16).replace('T', ' ')} UTC` : ''}: "${text}"`
        : `Your note: "${quote}"`,
      quote,
      proposalId,
    };
  }

  private async legacyNoteSource(noteId: string, quote: string): Promise<SourceView> {
    const n = await this.d.legacyNote(noteId);
    return {
      kind: 'telegram',
      tag: `note ${n ? short(n.receivedAt, this.d.timeZone) : ''}`.trim(),
      detail: n
        ? `Your Telegram note, ${n.receivedAt.slice(0, 16).replace('T', ' ')} UTC: "${n.text}"`
        : `Your Telegram note: "${quote}"`,
      quote,
    };
  }

  private async mailSource(messageId: string, quote: string): Promise<SourceView> {
    const m = await this.d.message(messageId);
    return {
      kind: 'mail',
      tag: `mail${m ? ` · ${m.from} · ${short(m.receivedAt, this.d.timeZone)}` : ''}`,
      detail: `${m ? `${m.from}, ${m.receivedAt.slice(0, 10)}: ` : ''}"${quote}"`,
      quote,
    };
  }

  // ---- the brief, readiness, expenses -----------------------------------------------------------------

  async brief(id: string): Promise<string | null> {
    const e = await this.d.events.findById(id);
    return e ? renderBrief(await this.d.context(e)) : null;
  }

  async readiness(
    id: string,
  ): Promise<{ items: Readiness[]; text: string; closed?: string } | null> {
    const e = await this.d.events.findById(id);
    if (!e) return null;
    const ctx = await this.d.context(e);
    const items = readiness(ctx, this.d.now(), receiptsState(e._id, this.d.root));
    const closed = closedText(ctx);
    return { items, text: renderReadiness(items, ctx), ...(closed ? { closed } : {}) };
  }

  // ---- what a chat needs: it arrives knowing nothing, and keeps nothing ---------------------------------

  /** The organiser's list, as the morning report has it, with the titles the report leaves out. */
  async work(): Promise<{ events: unknown[] }> {
    const now = this.d.now();
    const all = await this.d.events.list();
    const list = await workList({
      events: () => Promise.resolve(all),
      context: this.d.context,
      receipts: (e) => reportState(e, this.d.root),
      now,
    });
    const before = comparedWith(
      readDailyState(join(this.d.root, 'private', 'daily')).list,
      utcToLocal(now.toISOString(), this.d.timeZone).day,
    );
    const lines = (ls: WorkLine[], marked: boolean): unknown[] =>
      ls.map(({ keys, ...l }) => ({ ...l, new: marked && isNew({ ...l, keys }, before) }));
    return {
      events: list.map((w) => ({
        eventId: w.eventId,
        title: all.find((e) => e._id === w.eventId)?.title ?? null,
        day: w.day,
        over: w.over,
        heading: w.heading,
        now: lines(w.now, true),
        you: lines(w.you, true),
        event: lines(w.event, false),
        unmade: lines(w.unmade, false),
      })),
    };
  }

  /**
   * One event's facts, to write from. `facts` are the ones a text is checked against when it is handed over
   * (listing-facts.ts), and go back with it as they are: only confirmed speakers are in them. The rest is what they leave out on purpose.
   */
  async facts(id: string): Promise<object | null> {
    const e = await this.d.events.findById(id);
    if (!e) return null;
    const ctx = await this.d.context(e);
    const now = this.d.now();
    return {
      eventId: e._id,
      title: e.title,
      phase: e.phase,
      day: e.date ? utcToLocal(e.date, ctx.timeZone).day : null,
      over: isOver(ctx, now),
      facts: postFacts(ctx),
      registrationLink: registrationLink(e) ?? null,
      capacity: e.capacity?.value ?? null,
      city: cityOf(ctx) ?? null,
      speakers: activeTalks(ctx).map((t) => ({
        speakerId: t.speakerId,
        name: speakerName(ctx, t.speakerId),
        confirmed: isConfirmed(ctx, t),
        linkedin: ctx.speakers.get(t.speakerId.toLowerCase())?.handles.linkedin ?? null,
        photo: (t.photo && insideEventFolder(e._id, t.photo.path, this.d.root)) ?? null,
      })),
      activationForm: activationForm(ctx).map((l) => ({ label: l.label, value: l.value ?? null })),
      runOfShow: runOfShowLines(ctx),
      outcome: e.outcome ?? null,
      readiness: renderReadiness(readiness(ctx, now, receiptsState(e._id, this.d.root)), ctx),
    };
  }

  async slides(id: string): Promise<EventSlides | null> {
    const e = await this.d.events.findById(id);
    if (!e) return null;
    const s = await this.d.slides(await this.d.context(e));
    // `shows` is for the handover, which reads it itself.
    return { ...s, images: s.images.map(({ shows: _, ...i }) => i) };
  }

  postExamples(): PostExamples {
    return postExamples(this.d.root);
  }

  async expenses(id: string): Promise<{
    lines: {
      n: number;
      date: string;
      merchant: string;
      issuer: string | null;
      description: string;
      category: string;
      amount: string;
      amountCents: number;
      currency: string;
      reimbursable: boolean;
      reasons: string[];
      noReceiptReason: string | null;
      receipt: { name: string; servable: boolean; read: string; printedTotal: string } | null;
    }[];
    totals: { reimbursable: string; nonReimbursable: string; perCategory: Record<string, string> };
    orphans: { n: number; name: string; where: Orphan['where'] }[];
    draftPending: boolean;
  } | null> {
    const e = await this.d.events.findById(id);
    if (!e) return null;
    const lines = e.expenses ?? [];
    const t = expenseTotals(lines);
    return {
      lines: lines.map((l, i) => ({
        n: i + 1,
        date: l.date,
        merchant: l.merchant,
        issuer:
          l.receipt?.merchant && l.receipt.merchant !== l.merchant ? l.receipt.merchant : null,
        description: l.description,
        category: l.category,
        amount: centsToText(l.amountCents),
        amountCents: l.amountCents,
        currency: l.currency,
        reimbursable: l.reimbursable,
        reasons: l.reasons ?? [],
        noReceiptReason: l.noReceiptReason ?? null,
        receipt: l.receipt
          ? {
              name: l.receipt.path.replace(/^.*\//, ''),
              servable: insideEventFolder(e._id, l.receipt.path, this.d.root) !== undefined,
              read: l.receipt.read,
              printedTotal: l.receipt.printedTotal,
            }
          : null,
      })),
      totals: {
        reimbursable: centsToText(t.reimbursableCents),
        nonReimbursable: centsToText(t.nonReimbursableCents),
        perCategory: Object.fromEntries(
          Object.entries(t.perCategoryCents).map(([k, v]) => [k, centsToText(v)]),
        ),
      },
      orphans: (await this.orphans(e._id, lines)).map((o, i) => ({
        n: i + 1,
        name: o.path.replace(/^.*\//, ''),
        where: o.where,
      })),
      draftPending: receiptsState(e._id, this.d.root).draftPending,
    };
  }

  /** The file of expense line n (1-based), read from the record and checked to lie in the event's own folder. */
  async receiptOfLine(id: string, n: number): Promise<string | undefined> {
    const e = await this.d.events.findById(id);
    const path = e?.expenses?.[n - 1]?.receipt?.path;
    return e && path ? insideEventFolder(e._id, path, this.d.root) : undefined;
  }

  /** Orphan receipt n (1-based), from the server's own listing. */
  async orphan(id: string, n: number): Promise<string | undefined> {
    const e = await this.d.events.findById(id);
    if (!e) return undefined;
    const o = (await this.orphans(e._id, e.expenses ?? []))[n - 1];
    return o ? servableOrphan(e._id, o, this.d.root) : undefined;
  }

  /** The event's orphan receipts, its own folder's and the inbox's (cancelled or failed receipt proposals). */
  private async orphans(eventId: string, lines: readonly ExpenseLine[]): Promise<Orphan[]> {
    return allOrphans(eventId, lines, inboxOwners(await this.d.proposals.list()), this.d.root);
  }

  // ---- 5. the feed --------------------------------------------------------------------------------------

  async feed(eventId: string | null): Promise<FeedEntry[]> {
    const proposals = (await this.d.proposals.list()).filter((p) =>
      eventId === null ? !p.eventId && !p.result : (p.result?.eventId ?? p.eventId) === eventId,
    );
    const out: FeedEntry[] = proposals.map((p) => proposalEntry(p));
    if (eventId !== null) {
      const e = await this.d.events.findById(eventId);
      for (const entry of await this.d.ledger.forEntity('event', eventId)) {
        // Recorded, then stopped before the record was written: shown, and said to be so.
        for (const x of entry.earlier ?? [])
          out.push({ kind: 'change', at: x.at, ...changeOf({ ...entry, ...x }, NOT_WRITTEN) });
        if (!e || entry.versionAfter > e.version) {
          out.push({ kind: 'change', at: entry.at, ...changeOf(entry, NOT_WRITTEN) });
          continue;
        }
        // Changes a proposal made are under that proposal; the rest (commands, imports, the planner) stand alone.
        if (entry.proposalId && proposals.some((p) => p._id === entry.proposalId)) {
          const owner = out.find((o) => o.kind === 'proposal' && o.id === entry.proposalId);
          if (owner && owner.kind === 'proposal') owner.changes.push(changeOf(entry));
          continue;
        }
        out.push({ kind: 'change', at: entry.at, ...changeOf(entry) });
      }
      // M8: a speaker's status a note changed (declined) is listed under that note.
      const ctx = e ? await this.d.context(e) : undefined;
      for (const t of e?.speakers ?? []) {
        for (const entry of await this.d.ledger.forEntity(
          'speaker',
          t.speakerId,
          ctx?.speakers.get(t.speakerId.toLowerCase())?.version,
        )) {
          const owner = out.find((o) => o.kind === 'proposal' && o.id === entry.proposalId);
          if (owner && owner.kind === 'proposal') {
            const c = changeOf(entry);
            owner.changes.push({
              ...c,
              changes: c.changes.map((x) => ({ ...x, path: `speaker ${t.speakerId}: ${x.path}` })),
            });
          }
        }
      }
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
  }
}

interface ChangeView {
  via: string;
  versionAfter: number;
  changes: { path: string; before?: unknown; after?: unknown; source: string }[];
}

type FeedEntry =
  | ({ kind: 'change'; at: string } & ChangeView)
  | {
      kind: 'proposal';
      at: string;
      id: string;
      producer: string;
      surface: string;
      text: string;
      state: string;
      settled: boolean;
      history: { at: string; surface: string; what: string }[];
      versionAfter: number | null;
      changes: ChangeView[];
    };

function sourceLine(s: WriteSource): string {
  switch (s.kind) {
    case 'note':
    case 'telegram':
    case 'paste':
      return `"${s.quote}"`;
    case 'mail':
      return `mail: "${s.quote}"`;
    case 'receipt':
      return `receipt ${s.path.replace(/^.*\//, '')}`;
    case 'typed':
      return `typed: ${s.command}`;
    case 'import':
      return `import ${s.file}${s.line ? `: "${s.line}"` : ''}`;
    case 'planner_brief':
      return 'planner estimate';
    case 'agent':
      return s.name;
    case 'seed':
      return `seed ${s.file}`;
  }
}

/** M7: the ledger is written first, so an entry can stand for a write that never happened. */
const NOT_WRITTEN = ' (NOT written: it stopped before the record was changed)';

function changeOf(e: LedgerEntry, note = ''): ChangeView {
  return {
    via: `${e.via}${note}`,
    versionAfter: e.versionAfter,
    changes: e.changes.map((c) => ({
      path: c.path,
      ...(c.before !== undefined ? { before: c.before } : {}),
      ...(c.after !== undefined ? { after: c.after } : {}),
      source: sourceLine(c.source),
    })),
  };
}

function proposalEntry(p: Proposal): FeedEntry {
  const text =
    p.payload.kind === 'note'
      ? p.payload.text
      : p.payload.kind === 'mail'
        ? `from your mail: ${p.payload.items.map((i) => i.display).join('; ')}`
        : p.payload.kind === 'logo'
          ? `a logo: ${p.payload.caption}`
          : `receipt${p.payload.originalName ? ` ${p.payload.originalName}` : ''}${p.payload.row ? `: ${p.payload.row.date ?? '?'} ${p.payload.row.merchant ?? '?'} ${p.payload.row.amountCents !== undefined ? centsToText(p.payload.row.amountCents) : '?'}` : ''}`;
  return {
    kind: 'proposal',
    at: p.payload.receivedAt,
    id: p._id,
    producer: p.producer,
    surface: p.origin.surface,
    text,
    state: p.state,
    settled: isSettled(p),
    history: p.history.map((h) => ({ at: h.at, surface: h.surface, what: h.what })),
    versionAfter: p.result?.versionAfter ?? null,
    changes: [],
  };
}
