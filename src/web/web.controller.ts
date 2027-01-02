import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve, sep } from 'node:path';
import { Body, Controller, Get, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import { MongoNetworkError, MongoServerSelectionError } from 'mongodb';
import { z } from 'zod';
import { PURPOSES } from '../domain/organisation-logo.js';
import { isSettled, type Proposal } from '../domain/proposal.schema.js';
import {
  HandOverBodySchema,
  PublicationError,
  Publications,
  PublishBodySchema,
  StaleFactsError,
} from '../events/publications.js';
import { whyGone } from '../events/staging.js';
import { ProposalService, type Action } from '../intake/proposal.service.js';
import { MAX_RECEIPT_BYTES, sniffReceipt } from '../intake/receipt/receipt.js';
import { RecordQueries } from './record-queries.js';

/**
 * M7: the page and its API. Everything here READS, through RecordQueries, except three routes, and those three call
 * the intake service, the same calls Telegram makes: `submitNote`, `submitReceipt`, `act`. There is no other write
 * path from the page (test/unit/web-boundary.test.ts, test/integration/web.test.ts).
 *
 * Two routes are the exceptions, both for the publishing chat, and neither writes a fact. `POST .../handover` keeps the
 * text of an output that is ready, and one of the event's slides. `POST .../published` marks an output published, because
 * the organiser has just said yes in that chat: where and when, nothing else, and only for what was handed over and waits. Every fact still goes through a
 * proposal, and neither route is to grow a field that is one (why: src/events/publications.ts).
 *
 * One read makes files: `/slides` draws the deck's images, under private/deck/slides/ (src/deck/deck-slides.ts). Not the record.
 *
 * No route takes a file path: a receipt is asked for by its expense line, by its place in the server's own listing,
 * or by its proposal, and the path is read from the record.
 */

export const RECORD_QUERIES = Symbol('RECORD_QUERIES');
export const WEB_ROOT = Symbol('WEB_ROOT');

/** How long a settled proposal stays in the chat, so the outcome is seen. */
const SETTLED_SHOWN_MS = 10 * 60_000;

const ActionSchema: z.ZodType<Action> = z.discriminatedUnion('t', [
  z
    .object({ t: z.literal('toggle'), field: z.number().int().nonnegative(), to: z.boolean() })
    .strict(),
  z
    .object({
      t: z.literal('answer'),
      question: z.number().int().nonnegative(),
      option: z.number().int().nonnegative(),
    })
    .strict(),
  z.object({ t: z.literal('yes'), candidate: z.number().int().nonnegative() }).strict(),
  z.object({ t: z.literal('no'), candidate: z.number().int().nonnegative() }).strict(),
  z.object({ t: z.literal('other') }).strict(),
  z.object({ t: z.literal('new') }).strict(),
  z.object({ t: z.literal('title'), title: z.string().max(300) }).strict(),
  z.object({ t: z.literal('date'), choice: z.number().int().nonnegative() }).strict(),
  z.object({ t: z.literal('confirm'), to: z.boolean() }).strict(),
  z.object({ t: z.literal('write') }).strict(),
  z.object({ t: z.literal('save'), purpose: z.enum(PURPOSES) }).strict(),
  z.object({ t: z.literal('cancel') }).strict(),
]);
const ActBodySchema = z
  .object({ action: ActionSchema, version: z.number().int().positive() })
  .strict();
const NoteBodySchema = z
  .object({ text: z.string().max(4000), clientId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/) })
  .strict();
const ID = /^[0-9a-f]{24}$/i;

/** The page, read once, with the hashes its inline script and style are allowed by. */
function loadPage(root: string): { html: string; csp: string } {
  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  const hash = (re: RegExp): string[] =>
    [...html.matchAll(re)].map(
      (m) =>
        `'sha256-${createHash('sha256')
          .update(m[1] ?? '')
          .digest('base64')}'`,
    );
  const scripts = hash(/<script>([\s\S]*?)<\/script>/g);
  const styles = hash(/<style>([\s\S]*?)<\/style>/g);
  const csp = [
    "default-src 'none'",
    `script-src ${scripts.join(' ') || "'none'"}`,
    `style-src ${styles.join(' ') || "'none'"}`,
    "connect-src 'self'",
    "img-src 'self' blob:",
    "frame-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  return { html, csp };
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** For the chat's two routes: what is wrong with a body, field by field, so that it can be put right. No value is said back. */
function chatBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body);
  if (r.success) return r.data;
  const wrong = r.error.issues
    .slice(0, 5)
    .map((i) => (i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message))
    .join('; ');
  const extra = r.error.issues.some((i) => i.code === 'unrecognized_keys' && i.path.length === 0);
  throw new HttpError(
    400,
    `Malformed request: ${wrong}. Nothing was recorded.${extra ? ' No fact of the record is changed here: the organiser sends the bot a note, and confirms it.' : ''}`.slice(
      0,
      1000,
    ),
  );
}

@Controller()
export class WebController {
  private readonly page: { html: string; csp: string } | undefined;

  constructor(
    @Inject(ProposalService) private readonly intake: ProposalService,
    @Inject(RECORD_QUERIES) private readonly q: RecordQueries,
    @Inject(WEB_ROOT) private readonly root: string,
    @Inject(Publications) private readonly publications: Publications,
  ) {
    // The page ships with the code, not with the data: it is read from the code's own checkout.
    const code = process.cwd();
    this.page = existsSync(join(code, 'web', 'index.html')) ? loadPage(code) : undefined;
  }

  /** One answer per route: JSON, 404 when there is nothing, 503 when MongoDB is not reachable. */
  private async json(res: ServerResponse, fn: () => Promise<unknown>): Promise<void> {
    let status = 200;
    let body: unknown;
    try {
      body = await fn();
      if (body === null || body === undefined) {
        status = 404;
        body = { error: 'not found' };
      }
    } catch (err) {
      if (err instanceof HttpError) {
        status = err.status;
        body = { error: err.message };
      } else if (err instanceof StaleFactsError) {
        status = 409;
        body = { error: err.message, changed: err.changed, facts: err.facts };
      } else if (err instanceof PublicationError) {
        status = err.notFound ? 404 : 422;
        body = { error: err.message };
      } else if (err instanceof MongoServerSelectionError || err instanceof MongoNetworkError) {
        status = 503;
        body = { error: 'MongoDB is not reachable.' };
      } else if (err instanceof z.ZodError) {
        status = 400;
        body = { error: 'malformed request' };
      } else {
        status = 500;
        body = { error: err instanceof Error ? err.name : 'error' };
      }
    }
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(body));
  }

  private sendFile(
    res: ServerResponse,
    abs: string | undefined,
    why = 'No receipt there, or not inside the event’s own folder.',
  ): void {
    if (!abs) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(why);
      return;
    }
    const head = readFileSync(abs).subarray(0, 16);
    res.statusCode = 200;
    res.setHeader('Content-Type', sniffReceipt(head) ?? 'application/octet-stream');
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; frame-ancestors 'self'");
    createReadStream(abs).pipe(res);
  }

  // ---- the page ---------------------------------------------------------------------------------------

  @Get()
  index(@Res() res: ServerResponse): void {
    if (!this.page) {
      res.statusCode = 404;
      res.end('web/index.html is missing');
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', this.page.csp);
    res.end(this.page.html);
  }

  // ---- reads --------------------------------------------------------------------------------------------

  @Get('api/events')
  async events(@Res() res: ServerResponse): Promise<void> {
    await this.json(res, () => this.q.events());
  }

  @Get('api/events/:id')
  async event(@Param('id') id: string, @Res() res: ServerResponse): Promise<void> {
    await this.json(res, async () => (ID.test(id) ? await this.q.event(id) : null));
  }

  @Get('api/events/:id/brief')
  async brief(@Param('id') id: string, @Res() res: ServerResponse): Promise<void> {
    await this.json(res, async () => {
      const text = ID.test(id) ? await this.q.brief(id) : null;
      return text === null ? null : { text };
    });
  }

  @Get('api/events/:id/readiness')
  async readiness(@Param('id') id: string, @Res() res: ServerResponse): Promise<void> {
    await this.json(res, async () => (ID.test(id) ? await this.q.readiness(id) : null));
  }

  // What a chat asks before it writes a post with the organiser: what there is to do, one event's facts, its slides, and
  // the organiser's own posts to write like (docs/outputs.md, "What a chat reads").

  @Get('api/work')
  async work(@Res() res: ServerResponse): Promise<void> {
    await this.json(res, () => this.q.work());
  }

  @Get('api/events/:id/facts')
  async facts(@Param('id') id: string, @Res() res: ServerResponse): Promise<void> {
    await this.json(res, async () => (ID.test(id) ? await this.q.facts(id) : null));
  }

  @Get('api/events/:id/slides')
  async slides(@Param('id') id: string, @Res() res: ServerResponse): Promise<void> {
    await this.json(res, async () => (ID.test(id) ? await this.q.slides(id) : null));
  }

  @Get('api/post-examples')
  async postExamples(@Res() res: ServerResponse): Promise<void> {
    await this.json(res, () => Promise.resolve(this.q.postExamples()));
  }

  /** What a chat has to publish, across all events: produced and not out, and a Luma page that is out of date. */
  @Get('api/waiting')
  async waiting(@Res() res: ServerResponse): Promise<void> {
    await this.json(res, async () => ({ items: await this.publications.waiting() }));
  }

  /** A text the chat wrote, for an output that is ready. No fact: what it wrote from is compared, never stored. */
  @Post('api/events/:id/handover')
  async handover(
    @Param('id') id: string,
    @Body() body: unknown,
    @Res() res: ServerResponse,
  ): Promise<void> {
    await this.json(res, async () =>
      ID.test(id)
        ? await this.publications.handOverFromChat(id, chatBody(HandOverBodySchema, body))
        : null,
    );
  }

  /** The other write that is not a proposal: output X of event Y, which waits, is published, there, then. */
  @Post('api/events/:id/published')
  async published(
    @Param('id') id: string,
    @Body() body: unknown,
    @Res() res: ServerResponse,
  ): Promise<void> {
    await this.json(res, async () => {
      if (!ID.test(id)) return null;
      const { output, speakerId, url, at } = chatBody(PublishBodySchema, body);
      return await this.publications.markPublishedFromChat(
        { eventId: id, output, url, ...(speakerId ? { speakerId } : {}), ...(at ? { at } : {}) },
        {
          via: 'agent',
          source: { kind: 'agent', name: 'the publishing chat, on your yes' },
        },
      );
    });
  }

  @Get('api/events/:id/expenses')
  async expenses(@Param('id') id: string, @Res() res: ServerResponse): Promise<void> {
    await this.json(res, async () => (ID.test(id) ? await this.q.expenses(id) : null));
  }

  @Get('api/events/:id/feed')
  async feed(@Param('id') id: string, @Res() res: ServerResponse): Promise<void> {
    await this.json(res, async () => (ID.test(id) ? await this.q.feed(id) : null));
  }

  @Get('api/feed')
  async globalFeed(@Res() res: ServerResponse): Promise<void> {
    await this.json(res, () => this.q.feed(null));
  }

  @Get('api/events/:id/expenses/:n/receipt')
  async lineReceipt(
    @Param('id') id: string,
    @Param('n') n: string,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const i = Number(n);
    this.sendFile(
      res,
      ID.test(id) && Number.isInteger(i) && i > 0 ? await this.q.receiptOfLine(id, i) : undefined,
    );
  }

  @Get('api/events/:id/orphans/:n')
  async orphanReceipt(
    @Param('id') id: string,
    @Param('n') n: string,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const i = Number(n);
    this.sendFile(
      res,
      ID.test(id) && Number.isInteger(i) && i > 0 ? await this.q.orphan(id, i) : undefined,
    );
  }

  /** A receipt proposal's file, while it is in the queue: its path is the proposal's, under private/events/. */
  @Get('api/proposals/:id/receipt')
  async proposalReceipt(@Param('id') id: string, @Res() res: ServerResponse): Promise<void> {
    const p = ID.test(id) ? await this.intake.get(id) : null;
    if (!p || p.payload.kind !== 'receipt') {
      this.sendFile(res, undefined);
      return;
    }
    const root = this.root;
    const base = join(root, 'private', 'events');
    const abs = resolve(root, p.payload.file);
    if (!existsSync(base) || !existsSync(abs)) {
      this.sendFile(res, undefined, whyGone(abs, root));
      return;
    }
    const real = realpathSync(abs);
    const inside = real.startsWith(realpathSync(base) + sep) && lstatSync(real).isFile();
    this.sendFile(res, inside ? real : undefined);
  }

  // ---- 6. the chat: the same service, the same proposals, the same buttons as Telegram ------------------

  private async withView(p: Proposal): Promise<unknown> {
    const view = await this.intake.view(p);
    return {
      view,
      origin: p.origin.surface,
      receivedAt: p.payload.receivedAt,
      note:
        p.payload.kind === 'note'
          ? p.payload.text
          : p.payload.kind === 'logo'
            ? p.payload.caption
            : null,
      receipt: p.payload.kind === 'receipt' ? `/api/proposals/${p._id}/receipt` : null,
      receiptName: p.payload.kind === 'receipt' ? (p.payload.originalName ?? null) : null,
    };
  }

  @Get('api/queue')
  async queue(@Res() res: ServerResponse): Promise<void> {
    await this.json(res, async () => {
      const since = new Date(Date.now() - SETTLED_SHOWN_MS).toISOString();
      const open = await this.intake.open();
      const recent = (await this.intake.changedSince(since)).filter((p) => isSettled(p));
      const all = [...open, ...recent.filter((r) => !open.some((o) => o._id === r._id))].sort(
        (a, b) => a.payload.receivedAt.localeCompare(b.payload.receivedAt),
      );
      return { proposals: await Promise.all(all.map((p) => this.withView(p))) };
    });
  }

  @Post('api/notes')
  async note(@Body() body: unknown, @Res() res: ServerResponse): Promise<void> {
    await this.json(res, async () => {
      const b = NoteBodySchema.parse(body);
      const r = await this.intake.submitNote({
        text: b.text,
        surface: 'web',
        origin: { surface: 'web', clientId: b.clientId },
        receivedAt: new Date().toISOString(),
      });
      if (r.refusal) throw new HttpError(422, r.refusal);
      if (!r.proposal) return null;
      this.readInBackground(r.proposal._id);
      return await this.withView(r.proposal);
    });
  }

  @Post('api/receipts')
  async receipt(
    @Req() req: IncomingMessage,
    @Query('clientId') clientId: string | undefined,
    @Query('name') name: string | undefined,
    @Res() res: ServerResponse,
  ): Promise<void> {
    await this.json(res, async () => {
      if (!clientId || !/^[A-Za-z0-9_-]{8,64}$/.test(clientId))
        throw new HttpError(400, 'clientId');
      const bytes = await readBody(req, MAX_RECEIPT_BYTES);
      const r = await this.intake.submitReceipt({
        bytes,
        surface: 'web',
        origin: { surface: 'web', clientId },
        receivedAt: new Date().toISOString(),
        ...(name ? { originalName: name.slice(0, 120) } : {}),
        sentAs: 'file',
      });
      if (r.refusal) throw new HttpError(422, r.refusal);
      if (!r.proposal) return null;
      this.readInBackground(r.proposal._id);
      return await this.withView(r.proposal);
    });
  }

  @Post('api/proposals/:id/actions')
  async act(
    @Param('id') id: string,
    @Body() body: unknown,
    @Res() res: ServerResponse,
  ): Promise<void> {
    await this.json(res, async () => {
      if (!ID.test(id)) return null;
      const b = ActBodySchema.parse(body);
      const r = await this.intake.act(id, b.action, b.version, 'web');
      if (!r.proposal) return null;
      return {
        ...((await this.withView(r.proposal)) as object),
        notice: r.notice ?? null,
        tell: r.tell ?? null,
        refused: r.refused ?? false,
      };
    });
  }

  /** The model call runs after the answer: the page polls the queue and sees it when it is done. */
  private readInBackground(id: string): void {
    void this.intake.process(id).catch((err: unknown) => {
      console.error(
        `${new Date().toISOString()} intake: reading ${id} failed: ${err instanceof Error ? err.name : 'error'}`,
      );
    });
  }
}

/** The request body, at most `max` bytes: a larger one is refused before it is all read. */
async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += b.length;
    if (size > max) throw new HttpError(413, 'larger than 20 MB');
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}
