import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { z } from 'zod';
import {
  CHAT_OUTPUTS,
  PUBLISHED_OUTPUTS,
  PublishedUrlSchema,
  isPublishedOutput,
  type Event,
  type HandedOverOutput,
  type Handover,
  type ImageSource,
  type Produced,
  type ChatOutput,
  type ShownFact,
} from '../domain/event.schema.js';
import { findBankDetails } from '../privacy/bank-details.js';
import { declareWrite, type WriteDeclaration } from '../record/provenance.js';
import type { EventAdmin } from './event-admin.js';
import {
  changedFacts,
  factChanges,
  factsOf,
  listingFacts,
  postFacts,
  type FactChange,
} from './listing-facts.js';
import { imageChanges } from '../deck/deck-plan.js';
import { imageSource, type EventSlides } from '../deck/deck-slides.js';
import { utcToLocal } from './local-time.js';
import { reportFacts } from './expense-form.js';
import { storeOutput, storeReport } from './material.js';
import { readPublishedNote, resolvePublished, type Target } from './publication-note.js';
import {
  blockedOn,
  closedOn,
  dayMonth,
  hasHappened,
  isOver,
  OUTPUT_OF,
  readiness,
  type Readiness,
} from './readiness.js';
import { insideEventFolder } from './receipt-files.js';
import { speakerName, type RecordContext } from './record-view.js';

/**
 * The stage between "can be produced" and "published". A generator hands its artefact over (`handOver`); a chat asks
 * what waits, across all events (`waiting`); and once it is out, it is marked published: by the chat's one route
 * (`markPublishedFromChat`), or by the organiser (`markPublished`), typed to the bot (`typed`) or to `event produced`. The expense report waits the same way (`handOverReport`),
 * and is never published: `event produced` records it as done, and `markPublished` does not take it. Nor the MC script: it
 * is handed over like a post, is read from on the evening, and stays, so the record has what was read.
 *
 * `markPublished` IS THE EXCEPTION to "every write is a proposal you confirm": the organiser has just said yes to the
 * chat, and the worst a wrong call does is put a bad URL on something already published. It writes where an output is
 * and when it went out, on what is published, and nothing else. Do not widen it: a date, a speaker, an organisation or a
 * venue goes through the proposal queue.
 *
 * The chat's way to it is narrower: only what was handed over and waits. The organiser's is not, because they also say what
 * they published by hand, which no text was ever handed over for. So the route must never call `markPublished` itself.
 *
 * `handOverFromChat` IS THE SECOND, and is narrower still: a text, and the name of one of the event's own slides, for
 * an output that is ready, or in place of its own text that waits. DO NOT WIDEN IT INTO A GENERAL WRITE, and here is why. The proposal queue is what makes the
 * record trustworthy: every fact in it was shown to the organiser with the words it came from, and confirmed. This
 * route skips that, and may, only because nothing it writes is a fact: a text that waits is read by the organiser
 * before it is published, and a wrong one costs a rewrite. A chat that could also "just fix the start time" here would
 * put a fact in the record that nobody confirmed, and every later page, post and form would repeat it. So the facts it
 * is sent are compared and thrown away, never stored; and a field that would make it handier belongs in a proposal.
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

/** The record changed while the text was being written: which facts, what they were and are. Nothing was recorded. */
export class StaleFactsError extends PublicationError {
  constructor(
    what: string,
    readonly changed: FactChange[],
    lines: string[],
    /** As they are now: sent back with the corrected text. */
    readonly facts: ShownFact[],
  ) {
    super(
      `The record changed since ${what} was written: ${lines.join('; ')}. Nothing was recorded. Correct only that in the text, and send it again with the facts given here.`,
    );
    this.name = 'StaleFactsError';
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
  /** The deck the image was drawn from, and in `changed`, whether that has moved on. Null: no image, or not a slide. */
  imageFrom: ImageSource | null;
  /** The expense report's two files, absolute; null for every other output. `receipts` is null when no row has one. */
  files: { form: string | null; receipts: string | null } | null;
  producedAt: string | null;
  url: string | null;
  /** What changed since it was made: facts of its text (or the report's rows), of its image, and the deck. With `produced`: correct it first. */
  changed: string[];
  problem: string | null;
}

interface PublishInput extends Target {
  url: string;
  /** When it went out. Default: now. */
  at?: string;
}

interface PublishResult {
  /** False when it was already recorded so: nothing was written. */
  written: boolean;
  /** "the announcement post of Vector search in production". */
  what: string;
  state: 'done' | 'live' | 'outdated';
  url: string;
  at: string;
  changed: string[];
}

interface PublicationDeps {
  admin: EventAdmin;
  context: (e: Event) => Promise<RecordContext>;
  now: () => Date;
  root: string;
  /** The event's slide images, drawn from the deck as it is now: a chat names one of these, and nothing else here. */
  slides: (ctx: RecordContext) => Promise<EventSlides>;
}

/** The image of a text, when it has one. */
interface WithImage {
  image?: string;
  imageFrom?: ImageSource;
  imageShows?: NonNullable<Handover['imageShows']>;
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

/** What a chat cannot record, and the organiser can. */
const BY_HAND =
  'the organiser tells the bot that it is published, with its link (or runs npm run event -- produced)';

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
            : t.output === 'thank_you_post'
              ? 'the thank-you post'
              : t.output === 'mc_script'
                ? 'the MC script'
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
    a: {
      output: ChatOutput;
      speakerId?: string;
      text: string;
      image?: string;
      /** When the image is a slide of the event's deck. */
      imageFrom?: ImageSource;
      /** What the record puts on that slide. */
      imageShows?: NonNullable<Handover['imageShows']>;
    },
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
    if (a.output === 'mc_script' && a.image)
      throw new PublicationError(
        `${what} is read from, and has no image: send the text alone. Nothing was recorded.`,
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
        ...(files.image && a.imageFrom ? { imageFrom: a.imageFrom } : {}),
        ...(files.image && a.imageShows ? { imageShows: a.imageShows } : {}),
        shown: factsOf(a, postFacts(ctx)),
      },
      generator,
    );
  }

  /**
   * The same, from a chat that wrote the text with the organiser: the one route that takes it. `facts` are the ones it
   * wrote from, as `/facts` gave them. They are the fingerprint, sent whole and not as a hash, because the refusal has
   * to say what a fact WAS, and nothing here remembers what was read. They are compared, and never stored: what is kept
   * with the text (`shown`) is the record's own, read here.
   *
   * Only a `ready` output. A text that waits is replaced only when `replace` says so: a chat that knows nothing of it must
   * not write over it unawares. A page that is up is not handed over.
   */
  async handOverFromChat(
    eventId: string,
    a: HandOverBody,
  ): Promise<{ what: string; image: string | null; imageFrom: ImageSource | null }> {
    if ((a.output === 'speaker_post') !== (a.speakerId !== undefined))
      throw new PublicationError(
        'A speaker post names its speaker (speakerId); no other output does.',
      );
    const event = (await this.d.admin.list()).find((e) => lc(e._id) === lc(eventId));
    if (!event) throw new PublicationError('No such event.', true);
    const ctx = await this.d.context(event);
    const target: Which & { output: ChatOutput } = {
      output: a.output,
      ...(a.speakerId ? { speakerId: a.speakerId } : {}),
    };
    const what = this.name(ctx, target);
    this.mustBeOwed(ctx, target);
    const state = this.stateOf(ctx, target)?.state;
    if (state !== 'ready' && !(state === 'produced' && a.replace))
      throw new PublicationError(
        state === 'produced'
          ? `A text for ${what} is already here (GET /api/waiting has it): nothing was recorded. If this one is to take its place, send it again with "replace": true.`
          : state === 'outdated'
            ? `${what} is already up, and out of date: a page that is up is not handed over, and nothing was recorded. Correct the page itself. Then ${BY_HAND}: that records that it shows what the record says now.`
            : `${what} is already up, and shows what the record says: there is nothing to hand over, and nothing was recorded.`,
      );
    const [was, now] = [factsOf(target, a.facts), factsOf(target, postFacts(ctx))];
    const changed = factChanges(was, now);
    if (changed.length > 0)
      throw new StaleFactsError(what, changed, changedFacts(was, now), postFacts(ctx));
    // A corrected text keeps the picture that waits with it, unless another slide is named.
    const slide =
      a.slide === undefined ? this.waitingImage(ctx, target) : await this.slide(ctx, a.slide);
    const h = await this.handOver(
      ctx,
      { ...target, text: a.text, ...slide },
      'the publishing chat',
    );
    // Absolute, as `/waiting` gives it: this copy is the one to publish, and the one the record speaks of.
    return {
      what,
      image: (h.image && insideEventFolder(event._id, h.image, this.d.root)) ?? null,
      imageFrom: h.imageFrom ?? null,
    };
  }

  /** The image of the text that waits. One that is gone is said: a post must not lose its picture in silence. */
  private waitingImage(ctx: RecordContext, t: Which): WithImage {
    const h = (ctx.event.handovers ?? []).find(same(t));
    if (!h?.image) return {};
    const image = insideEventFolder(ctx.event._id, h.image, this.d.root);
    if (!image)
      throw new PublicationError(
        `The image that waits with ${this.name(ctx, t)} is not where it was recorded (${h.image}): nothing was recorded. Name a slide, from GET /api/events/${ctx.event._id}/slides.`,
      );
    // The text is being corrected, most likely for this very fact: the old picture must not go on with the new text.
    const old = imageChanges(ctx, h.imageShows);
    if (old.length > 0)
      throw new PublicationError(
        `The image that waits with ${this.name(ctx, t)} shows what the record no longer says (${old.join('; ')}): nothing was recorded. Name a slide that is ready, from GET /api/events/${ctx.event._id}/slides.`,
      );
    return {
      image,
      ...(h.imageFrom ? { imageFrom: h.imageFrom } : {}),
      ...(h.imageShows ? { imageShows: h.imageShows } : {}),
    };
  }

  /** By its name in the event's own list: a path, or a slide with something missing, is refused. */
  private async slide(ctx: RecordContext, name: string): Promise<WithImage> {
    const { images, problem, deck } = await this.d.slides(ctx);
    const found = images.find((i) => i.name === name);
    if (found?.ready)
      return {
        image: found.path,
        ...(deck ? { imageFrom: imageSource(deck, name) } : {}),
        ...(found.shows ? { imageShows: found.shows } : {}),
      };
    const ready = images.filter((i) => i.ready).map((i) => i.name);
    throw new PublicationError(
      `${
        found
          ? `The slide ${name} is not ready: ${found.why ?? 'something on it is missing.'}`
          : `There is no slide ${JSON.stringify(name)} for this event.${problem ? ` ${problem}` : ''}`
      }${ready.length > 0 ? ` Ready: ${ready.join(', ')}.` : ''} Nothing was recorded.`,
    );
  }

  /**
   * The expense report's two files, already checked (events/expense-produce.ts). Made again, it takes the place
   * of the one that waits, whose files stay and are still named: that one may be the one attached. After it was recorded
   * as done it is made again only when the record has changed, and only the organiser's command asks for it.
   *
   * The record is written as it is by then, not as it was when the making began: recorded as done or closed in between,
   * the report is not set to wait.
   */
  async handOverReport(
    ctx: RecordContext,
    files: { form: Buffer; receipts?: Buffer },
    generator: string,
  ): Promise<Handover> {
    this.mustBeOwed(ctx, { output: 'expense_report' });
    const now = this.d.now();
    const report = same({ output: 'expense_report' });
    const doneIn = (e: Event): string => JSON.stringify((e.produced ?? []).find(report) ?? null);
    const stillOwed = (cur: Event): void => {
      if (cur.closedAt !== undefined)
        throw new PublicationError(
          'The event was closed while its expense report was being made: it was not set to wait.',
        );
      if (doneIn(cur) !== doneIn(ctx.event))
        throw new PublicationError(
          'The expense report was recorded as done while this one was being made: it was not set to wait.',
        );
    };
    // Making it takes seconds. Read again before a file is stored: a database that does not answer leaves none behind.
    stillOwed(await this.d.admin.find(ctx.event._id));
    const stored = storeReport(ctx.event._id, files, { root: this.d.root, now });
    try {
      return await this.record(
        ctx,
        (cur) => {
          stillOwed(cur);
          const replaced = reportVersions((cur.handovers ?? []).find(report));
          return {
            output: 'expense_report',
            ...(replaced.length > 0 ? { replaced } : {}),
            at: now.toISOString(),
            files: stored,
            shown: reportFacts(ctx.event.expenses ?? []),
          };
        },
        generator,
      );
    } catch (err) {
      // Nothing under src/ deletes them (test/unit/no-delete.test.ts): they are named instead.
      throw new PublicationError(
        `${err instanceof Error ? err.message : 'error'} (the files were stored, and the record may not name them: ${Object.values(stored).join(', ')})`,
      );
    }
  }

  private mustBeOpen(ctx: RecordContext, what: string): void {
    const closed = closedOn(ctx);
    if (closed)
      throw new PublicationError(
        `Nothing waits for ${what}: the event is closed, since ${closed}. Nothing was recorded. To open it again, tell the bot: open ${ctx.event.title}`,
      );
  }

  /** Refuses, before a file is stored, what nobody waits for. */
  private mustBeOwed(ctx: RecordContext, a: Which): void {
    const what = this.name(ctx, a);
    this.mustBeOpen(ctx, what);
    const now = this.stateOf(ctx, a);
    if (!now)
      throw new PublicationError(
        `Nothing waits for ${what}: the event is cancelled or over, or the speaker is not on it. Nothing was recorded.`,
      );
    if (now.state === 'blocked')
      throw new PublicationError(
        `${what} is blocked on ${blockedOn(now.blockedBy)}: nothing was recorded.`,
      );
    if (now.state === 'done' && !now.changed)
      throw new PublicationError(
        `${what} is already ${isPublishedOutput(a.output) ? 'published' : 'recorded as done'}: nothing was recorded.`,
      );
  }

  private async record(
    ctx: RecordContext,
    what: Handover | ((cur: Event) => Handover),
    generator: string,
  ): Promise<Handover> {
    let entry!: Handover;
    await declareWrite({ via: 'agent', source: { kind: 'agent', name: generator } }, () =>
      this.d.admin.patch(ctx.event._id, (cur) => {
        entry = typeof what === 'function' ? what(cur) : what;
        return { handovers: [...(cur.handovers ?? []).filter((p) => !same(entry)(p)), entry] };
      }),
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
      imageFrom: a?.imageFrom ?? null,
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
    return await this.mark(input, by, false);
  }

  /**
   * The same, for the chat's route: refused unless the output was handed over and waits. The same call again is not
   * refused, because it writes nothing. Everything else the organiser says themselves.
   */
  async markPublishedFromChat(input: PublishInput, by: WriteDeclaration): Promise<PublishResult> {
    return await this.mark(input, by, true);
  }

  /** Refuses what the chat may not record: why it does not wait, and who can record it. */
  private mustWait(ctx: RecordContext, t: Which): void {
    const now = this.stateOf(ctx, t);
    const handed = (ctx.event.handovers ?? []).some(same(t));
    if (handed && (now?.state === 'produced' || now?.state === 'outdated')) return;
    const what = this.name(ctx, t);
    const closed = closedOn(ctx);
    const why =
      now?.state === 'outdated'
        ? `${what} is up and out of date, and no new text of it waits.`
        : now?.state === 'done' || now?.state === 'live'
          ? `${what} is already recorded as published${now.url ? `, at ${now.url}` : ''}.`
          : closed
            ? `${what} does not wait: the event is closed, since ${closed}.`
            : handed
              ? `${what} was handed over, and does not wait any more: ${now?.state === 'blocked' ? `it is blocked on ${blockedOn(now.blockedBy)}` : 'the event is over, or the speaker is not on it'}.`
              : now?.state === 'blocked'
                ? `${what} was never handed over, and is blocked on ${blockedOn(now.blockedBy)}.`
                : `${what} was never handed over${now ? `: POST /api/events/${ctx.event._id}/handover comes first` : ''}.`;
    throw new PublicationError(
      `${why} Nothing was recorded. A chat records as published only what waits. If it is out all the same, ${BY_HAND}.`,
    );
  }

  private async mark(
    input: PublishInput,
    by: WriteDeclaration,
    onlyWaiting: boolean,
  ): Promise<PublishResult> {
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
    if (input.output === 'thank_you_post' && !hasHappened(ctx, this.d.now()))
      throw new PublicationError('That event has not happened yet: nothing was marked.');
    const facts = listingFacts(ctx);
    const target = same(input);
    const before = (event.produced ?? []).find(target);
    const pending = (event.handovers ?? []).find(target);
    const upToDate = input.output !== 'listing' || this.stateOf(ctx, input)?.state !== 'outdated';
    let written = false;
    if (before?.url !== url.data || pending || !upToDate) {
      if (onlyWaiting) this.mustWait(ctx, input);
      await declareWrite(by, () =>
        this.d.admin.patch(event._id, (cur) => {
          const made = (cur.handovers ?? []).find(target);
          // Looked at again in the event that is written: two calls at once must not both take one text.
          if (onlyWaiting && !made)
            throw new PublicationError(
              `${this.name(ctx, input)} does not wait any more: something else recorded it at this moment. Nothing was recorded.`,
            );
          const was = (cur.produced ?? []).find(target);
          const files = made ?? was;
          const entry: Produced = {
            output: input.output,
            ...(input.speakerId ? { speakerId: input.speakerId } : {}),
            on: at.toISOString(),
            url: url.data,
            ...(files?.text ? { text: files.text } : {}),
            ...(files?.image ? { image: files.image } : {}),
            ...(files?.imageFrom ? { imageFrom: files.imageFrom } : {}),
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
    const now = this.d.now();
    const all: RecordContext[] = [];
    for (const e of await this.d.admin.list())
      if (e.phase !== 'cancelled') all.push(await this.d.context(e));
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
    // A thank-you is about an event that has been, everything else about one to come. "The post" can be either, so an
    // event that is over counts for it while its thank-you waits.
    const thanksWaits = (c: RecordContext): boolean =>
      waiting.some((w) => w.output === 'thank_you_post' && w.eventId === c.event._id);
    const contexts = all.filter((c) =>
      note.what === 'thank_you_post'
        ? hasHappened(c, now)
        : !isOver(c, now) || (note.what === 'post' && thanksWaits(c)),
    );
    // A closed event only when the sentence is about no open one: otherwise every old event would be one to ask about.
    const open = contexts.filter((c) => c.event.closedAt === undefined);
    const first = resolvePublished(note, open, waiting);
    const wider = first.kind === 'one' ? first : resolvePublished(note, contexts, waiting);
    const r = wider.kind === 'one' || open.length === 0 ? wider : first;
    if (r.kind === 'note') return undefined;
    if (r.kind === 'ask')
      return `${r.why}\nNothing was marked. Send it again, for example: "the February announcement is published, https://..."`;
    try {
      const done = await this.markPublished(
        { ...r.target, url: note.url, at },
        { via: 'typed', source: { kind: 'typed', command: `Telegram: ${text}` } },
      );
      const closed = all.some(
        (c) => c.event._id === r.target.eventId && c.event.closedAt !== undefined,
      );
      return `${renderPublished(done)}${closed ? '\nThat event is closed, and stays closed.' : ''}`;
    } catch (err) {
      if (err instanceof PublicationError) return `${err.message} Nothing was marked.`;
      throw err;
    }
  }
}

/** The report that waits, then those it took the place of. */
const reportVersions = (h: Handover | undefined): NonNullable<Handover['replaced']> =>
  h?.files
    ? [{ at: h.at, files: h.files, ...(h.shown ? { shown: h.shown } : {}) }, ...(h.replaced ?? [])]
    : [];

/**
 * The expense report, attached and done: with the files that were, and their rows, so that a receipt that comes later
 * is seen to be missing from them. `attached`: the form's file name, when it was not the newest version. With no version
 * waiting, it is done with the rows the record has now.
 */
export function reportDone(cur: Event, on: string, attached?: string): Produced {
  const versions = reportVersions((cur.handovers ?? []).find(same({ output: 'expense_report' })));
  const made =
    attached === undefined
      ? versions[0]
      : versions.find((v) => basename(v.files.form) === basename(attached));
  if (attached !== undefined && !made)
    throw new PublicationError(
      `${basename(attached)} is not a report that waits for this event${versions.length > 0 ? `: ${versions.map((v) => basename(v.files.form)).join(', ')}` : ''}. Nothing was recorded.`,
    );
  const now = reportFacts(cur.expenses ?? []);
  const before = (cur.produced ?? []).find(same({ output: 'expense_report' }));
  const files =
    made?.files ??
    (before?.shown && changedFacts(before.shown, now).length === 0 ? before.files : undefined);
  const shown = made ? made.shown : now;
  return { output: 'expense_report', on, ...(files ? { files } : {}), ...(shown ? { shown } : {}) };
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

/** The handover route: all it may send. The event is in the path. Strict: a field of the record is refused, not ignored. */
export const HandOverBodySchema = z
  .object({
    output: z.enum(CHAT_OUTPUTS),
    speakerId: z
      .string()
      .regex(/^[0-9a-f]{24}$/i)
      .optional(),
    text: z.string().max(20_000),
    /** A slide's `name`, from `/slides`. */
    slide: z.string().max(200).optional(),
    /** A text for this output already waits, and this one takes its place. */
    replace: z.boolean().optional(),
    /** `facts`, from `/facts`, as they were read. */
    facts: z
      .array(z.object({ key: z.string(), label: z.string(), value: z.string() }).strict())
      .max(500),
  })
  .strict();
type HandOverBody = z.infer<typeof HandOverBodySchema>;

/** The published route: what it may send. The event is in the path. */
export const PublishBodySchema = z
  .object({
    output: z.enum(PUBLISHED_OUTPUTS),
    speakerId: z
      .string()
      .regex(/^[0-9a-f]{24}$/i)
      .optional(),
    url: z.string().max(2000),
    at: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();
