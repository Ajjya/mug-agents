import { readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  PublishedUrlSchema,
  isPublishedOutput,
  type Event,
  type HandedOverOutput,
  type Handover,
  type Produced,
  type PublishedOutput,
} from '../domain/event.schema.js';
import { findBankDetails } from '../privacy/bank-details.js';
import { declareWrite, type WriteDeclaration } from '../record/provenance.js';
import type { EventAdmin } from './event-admin.js';
import { listingFacts } from './listing-facts.js';
import { utcToLocal } from './local-time.js';
import { reportFacts } from './expense-form.js';
import { storeOutput, storeReport } from './material.js';
import { readPublishedNote, resolvePublished, type Target } from './publication-note.js';
import { blockedOn, dayMonth, isOver, OUTPUT_OF, readiness, type Readiness } from './readiness.js';
import { insideEventFolder } from './receipt-files.js';
import { speakerName, type RecordContext } from './record-view.js';

/**
 * The stage between "can be produced" and "published". A generator hands its artefact over (`handOver`); a chat asks
 * what waits, across all events (`waiting`); and once it is out, it is marked published (`markPublished`), by the
 * chat's one route or by a sentence typed to the bot (`typed`). The expense report waits the same way (`handOverReport`),
 * and is never published: `event produced` records it as done, and `markPublished` does not take it.
 *
 * `markPublished` IS THE EXCEPTION to "every write is a proposal you confirm": the organiser has just said yes to the
 * chat, and the worst a wrong call does is put a bad URL on something already published. It writes where an output is
 * and when it went out, on three outputs, and nothing else. Do not widen it: a date, a speaker, an organisation or a
 * venue goes through the proposal queue.
 */

/** Refused, and why, in words for the organiser. Nothing was written. */
export class PublicationError extends Error {
  constructor(
    message: string,
    readonly notFound = false,
  ) {
    super(message);
    this.name = 'PublicationError';
  }
}

export interface WaitingItem {
  eventId: string;
  event: string;
  /** The event's local day. */
  date: string | null;
  output: HandedOverOutput;
  speakerId: string | null;
  speaker: string | null;
  /** `produced`: publish it. `outdated` (the Luma page only): it is up at `url`, and needs updating. */
  state: 'produced' | 'outdated';
  /** Null for an outdated page whose new text is not written yet, or when the file is gone (`problem`). */
  text: string | null;
  /** Absolute paths. */
  textPath: string | null;
  image: string | null;
  /** The expense report's two files, absolute; null for every other output. `receipts` is null when no row has one. */
  files: { form: string | null; receipts: string | null } | null;
  producedAt: string | null;
  url: string | null;
  /** Facts that changed since it was made (the listing, and the expense report's rows). With state `produced`: the text is stale. */
  changed: string[];
  problem: string | null;
}

export interface PublishInput extends Target {
  url: string;
  /** When it went out. Default: now. */
  at?: string;
}

export interface PublishResult {
  /** False when it was already recorded so: nothing was written. */
  written: boolean;
  /** "the announcement post of Vector search in production". */
  what: string;
  state: 'done' | 'live' | 'outdated';
  url: string;
  at: string;
  changed: string[];
}

export interface PublicationDeps {
  admin: EventAdmin;
  context: (e: Event) => Promise<RecordContext>;
  now: () => Date;
  root: string;
}

/** One output of one event: a speaker post names its speaker. */
interface Which {
  output: HandedOverOutput;
  speakerId?: string;
}

const lc = (s: string | undefined): string => (s ?? '').toLowerCase();
const same =
  (t: { output: string; speakerId?: string | undefined }) =>
  (p: { output: string; speakerId?: string | undefined }): boolean =>
    p.output === t.output && lc(p.speakerId) === lc(t.speakerId);

/** A clock a little ahead is not a date in the future. */
const CLOCK_SLACK_MS = 5 * 60_000;

/** Each output on its own: a speaker post by its speaker, never the line that sums them up. */
const each = (list: Readiness[]): Readiness[] =>
  list.flatMap((r) => (r.consumer === 'Speaker posts' && r.parts ? r.parts : [r]));

export class Publications {
  constructor(private readonly d: PublicationDeps) {}

  private stateOf(ctx: RecordContext, t: Which): Readiness | undefined {
    return each(readiness(ctx, this.d.now())).find(
      (r) => OUTPUT_OF[r.consumer] === t.output && lc(r.speakerId) === lc(t.speakerId),
    );
  }

  private name(ctx: RecordContext, t: Which): string {
    const what =
      t.output === 'listing'
        ? 'the Luma page'
        : t.output === 'announcement'
          ? 'the announcement post'
          : t.output === 'expense_report'
            ? 'the expense report'
            : `the post about ${speakerName(ctx, t.speakerId ?? '')}`;
    return `${what} of ${ctx.event.title}`;
  }

  // ---- a generator finished -----------------------------------------------------------------------------

  /**
   * The text, and any image, of one output: kept with the event, and the output is `produced`. `ctx` is the record the
   * text was WRITTEN FROM, so a fact that changed while it was being written already counts as a change. Written again
   * before it is published, it replaces the one that waits (its files stay). `generator` names who made it.
   */
  async handOver(
    ctx: RecordContext,
    a: { output: PublishedOutput; speakerId?: string; text: string; image?: string },
    generator: string,
  ): Promise<Handover> {
    const what = this.name(ctx, a);
    const text = a.text.trim();
    if (text === '')
      throw new PublicationError(`The text of ${what} is empty: nothing was recorded.`);
    if (findBankDetails(text).length > 0)
      throw new PublicationError(
        `The text of ${what} has a bank detail in it: nothing was recorded.`,
      );
    this.mustBeOwed(ctx, a);
    const files = storeOutput(
      ctx.event._id,
      a.speakerId ? `${a.output}-${a.speakerId.toLowerCase()}` : a.output,
      { text, ...(a.image ? { image: a.image } : {}) },
      { root: this.d.root, now: this.d.now() },
    );
    return await this.record(
      ctx,
      {
        output: a.output,
        ...(a.speakerId ? { speakerId: a.speakerId } : {}),
        at: this.d.now().toISOString(),
        ...files,
        ...(a.output === 'listing' ? { shown: listingFacts(ctx) } : {}),
      },
      generator,
    );
  }

  /** The expense report's two files, already checked (events/expense-produce.ts). Made again, it replaces the one that waits. */
  async handOverReport(
    ctx: RecordContext,
    files: { form: Buffer; receipts?: Buffer },
    generator: string,
  ): Promise<Handover> {
    this.mustBeOwed(ctx, { output: 'expense_report' });
    const now = this.d.now();
    return await this.record(
      ctx,
      {
        output: 'expense_report',
        at: now.toISOString(),
        files: storeReport(ctx.event._id, files, { root: this.d.root, now }),
        shown: reportFacts(ctx.event.expenses ?? []),
      },
      generator,
    );
  }

  /** Refuses, before a file is stored, what nobody waits for. */
  private mustBeOwed(ctx: RecordContext, a: Which): void {
    const what = this.name(ctx, a);
    const now = this.stateOf(ctx, a);
    if (!now)
      throw new PublicationError(
        `Nothing waits for ${what}: the event is cancelled or over, or the speaker is not on it. Nothing was recorded.`,
      );
    if (now.state === 'blocked')
      throw new PublicationError(
        `${what} is blocked on ${blockedOn(now.blockedBy)}: nothing was recorded.`,
      );
    if (now.state === 'done')
      throw new PublicationError(
        `${what} is already ${isPublishedOutput(a.output) ? 'published' : 'recorded as done'}: nothing was recorded.`,
      );
  }

  private async record(ctx: RecordContext, entry: Handover, generator: string): Promise<Handover> {
    await declareWrite({ via: 'agent', source: { kind: 'agent', name: generator } }, () =>
      this.d.admin.patch(ctx.event._id, (cur) => ({
        handovers: [...(cur.handovers ?? []).filter((p) => !same(entry)(p)), entry],
      })),
    );
    return entry;
  }

  // ---- what waits, across all events --------------------------------------------------------------------

  async waiting(): Promise<WaitingItem[]> {
    const events = (await this.d.admin.list())
      .filter((e) => e.handovers?.length || e.produced?.some((p) => p.shown))
      .sort((a, b) => (a.date ?? '9999').localeCompare(b.date ?? '9999'));
    const out: WaitingItem[] = [];
    for (const e of events) {
      const ctx = await this.d.context(e);
      for (const r of each(readiness(ctx, this.d.now())))
        if (r.state === 'produced' || r.state === 'outdated') out.push(this.item(ctx, r));
    }
    return out;
  }

  private item(
    ctx: RecordContext,
    r: Extract<Readiness, { state: 'produced' | 'outdated' }>,
  ): WaitingItem {
    const e = ctx.event;
    const a = r.artefact;
    const file = (p: string | undefined): string | null =>
      (p && insideEventFolder(e._id, p, this.d.root)) ?? null;
    const textPath = file(a?.text);
    const image = file(a?.image);
    const files = a?.files ? { form: file(a.files.form), receipts: file(a.files.receipts) } : null;
    const gone = [
      ...(a?.text && !textPath ? [`the text (${a.text})`] : []),
      ...(a?.image && !image ? [`the image (${a.image})`] : []),
      ...(a?.files && !files?.form ? [`the form (${a.files.form})`] : []),
      ...(a?.files?.receipts && !files?.receipts ? [`the receipts (${a.files.receipts})`] : []),
    ];
    return {
      eventId: e._id,
      event: e.title,
      date: e.date ? utcToLocal(e.date, ctx.timeZone).day : null,
      output: OUTPUT_OF[r.consumer] as HandedOverOutput,
      speakerId: r.speakerId ?? null,
      speaker: r.speakerId ? speakerName(ctx, r.speakerId) : null,
      state: r.state,
      text: textPath ? readFileSync(textPath, 'utf8').trimEnd() : null,
      textPath,
      image,
      files,
      producedAt: a?.at ?? null,
      url: r.state === 'outdated' ? r.url : null,
      changed: r.changed,
      problem: gone.length > 0 ? `${gone.join(' and ')} is not where it was recorded` : null,
    };
  }

  // ---- it is out ----------------------------------------------------------------------------------------

  /**
   * Published, there, then. Also for something published by hand that no generator made. The same call again changes
   * nothing; another URL replaces a wrong one; for the Luma page, it says the page now shows what its text said (or,
   * with no new text waiting, what the record says now).
   */
  async markPublished(input: PublishInput, by: WriteDeclaration): Promise<PublishResult> {
    const url = PublishedUrlSchema.safeParse(input.url);
    if (!url.success)
      throw new PublicationError(
        `Not a web address: ${url.error.issues[0]?.message ?? 'refused'}.`,
      );
    const at = input.at ? new Date(input.at) : this.d.now();
    if (at.getTime() > this.d.now().getTime() + CLOCK_SLACK_MS)
      throw new PublicationError('That time is in the future: published is said once it is out.');
    if ((input.output === 'speaker_post') !== (input.speakerId !== undefined))
      throw new PublicationError(
        'A speaker post names its speaker (speakerId); no other output does.',
      );
    const event = (await this.d.admin.list()).find((e) => lc(e._id) === lc(input.eventId));
    if (!event) throw new PublicationError('No such event.', true);
    if (event.phase === 'cancelled')
      throw new PublicationError('That event is cancelled: nothing was marked.');
    if (
      input.speakerId !== undefined &&
      !(event.speakers ?? []).some((t) => lc(t.speakerId) === lc(input.speakerId))
    )
      throw new PublicationError("That speaker is not on this event's record.");

    const ctx = await this.d.context(event);
    const facts = listingFacts(ctx);
    const target = same(input);
    const before = (event.produced ?? []).find(target);
    const pending = (event.handovers ?? []).find(target);
    const upToDate = input.output !== 'listing' || this.stateOf(ctx, input)?.state !== 'outdated';
    let written = false;
    if (before?.url !== url.data || pending || !upToDate) {
      await declareWrite(by, () =>
        this.d.admin.patch(event._id, (cur) => {
          const made = (cur.handovers ?? []).find(target);
          const was = (cur.produced ?? []).find(target);
          const files = made ?? was;
          const entry: Produced = {
            output: input.output,
            ...(input.speakerId ? { speakerId: input.speakerId } : {}),
            on: at.toISOString(),
            url: url.data,
            ...(files?.text ? { text: files.text } : {}),
            ...(files?.image ? { image: files.image } : {}),
            ...(input.output === 'listing' ? { shown: made?.shown ?? facts } : {}),
          };
          return {
            produced: [...(cur.produced ?? []).filter((p) => !target(p)), entry],
            ...(made ? { handovers: (cur.handovers ?? []).filter((p) => !target(p)) } : {}),
          };
        }),
      );
      written = true;
    }
    const after = await this.d.context(await this.d.admin.find(event._id));
    const state = this.stateOf(after, input);
    return {
      written,
      what: this.name(after, input),
      state: state?.state === 'live' || state?.state === 'outdated' ? state.state : 'done',
      url: url.data,
      at: written ? at.toISOString() : (before?.on ?? at.toISOString()),
      changed: state?.state === 'outdated' ? state.changed : [],
    };
  }

  /**
   * The same, typed to the bot. Undefined when the message is not that sentence (it is a note). Otherwise the answer to
   * send back: what was marked, or what is not clear, with nothing written.
   */
  async typed(text: string, at: string): Promise<string | undefined> {
    const note = readPublishedNote(text);
    if (!note) return undefined;
    const contexts: RecordContext[] = [];
    for (const e of await this.d.admin.list()) {
      if (e.phase === 'cancelled') continue;
      const ctx = await this.d.context(e);
      if (!isOver(ctx, this.d.now())) contexts.push(ctx);
    }
    const waiting = (await this.waiting())
      .filter((w) => w.state === 'produced')
      .flatMap((w): Target[] =>
        isPublishedOutput(w.output)
          ? [
              {
                eventId: w.eventId,
                output: w.output,
                ...(w.speakerId ? { speakerId: w.speakerId } : {}),
              },
            ]
          : [],
      );
    const r = resolvePublished(note, contexts, waiting);
    if (r.kind === 'note') return undefined;
    if (r.kind === 'ask')
      return `${r.why}\nNothing was marked. Send it again, for example: "the February announcement is published, https://..."`;
    try {
      const done = await this.markPublished(
        { ...r.target, url: note.url, at },
        { via: 'typed', source: { kind: 'typed', command: `Telegram: ${text}` } },
      );
      return renderPublished(done);
    } catch (err) {
      if (err instanceof PublicationError) return `${err.message} Nothing was marked.`;
      throw err;
    }
  }
}

/** What was marked, in words: the bot's answer and the command's. */
export function renderPublished(r: PublishResult): string {
  return [
    `${r.written ? 'Marked published' : 'Already marked published'}: ${r.what}, ${dayMonth(r.at.slice(0, 10))}.`,
    r.url,
    ...(r.state === 'outdated'
      ? [`The page is already out of date: ${r.changed.join('; ')}.`]
      : []),
  ].join('\n');
}

const plural = (n: number, one: string, many: string): string =>
  `${String(n)} ${n === 1 ? one : many}`;

/** The daily message's line: counts only. Undefined when nothing waits. */
export function waitingLine(
  items: readonly Pick<WaitingItem, 'output' | 'state'>[],
): string | undefined {
  const reports = items.filter((i) => i.output === 'expense_report').length;
  const posts = items.filter((i) => i.output !== 'listing').length - reports;
  const pages = items.filter((i) => i.output === 'listing');
  const page = (n: number, words: string): string[] =>
    n === 0 ? [] : [n === 1 ? `Luma page ${words}` : `${String(n)} Luma pages ${words}`];
  const parts = [
    ...(posts > 0 ? [`${plural(posts, 'post', 'posts')} waiting to publish`] : []),
    ...page(pages.filter((i) => i.state === 'produced').length, 'not created yet'),
    ...page(pages.filter((i) => i.state === 'outdated').length, 'out of date'),
    ...(reports > 0
      ? [`${plural(reports, 'expense report', 'expense reports')} to attach to the closing form`]
      : []),
  ];
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/** The chat's route: what it may send. The event is in the path. */
export const PublishBodySchema = z
  .object({
    output: z.enum(['announcement', 'speaker_post', 'listing']),
    speakerId: z
      .string()
      .regex(/^[0-9a-f]{24}$/i)
      .optional(),
    url: z.string().max(2000),
    at: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();
