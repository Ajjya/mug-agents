import { AsyncLocalStorage } from 'node:async_hooks';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Collection, ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AppModule } from '../../src/app.module.js';
import { type AppConfig, parseEnv } from '../../src/config/env.schema.js';
import type { Event, ExpenseLine } from '../../src/domain/event.schema.js';
import type { NotePayload } from '../../src/domain/proposal.schema.js';
import { EventAdmin } from '../../src/events/event-admin.js';
import { Publications, type WaitingItem } from '../../src/events/publications.js';
import type { NoteIntake } from '../../src/events/speaker-intake.js';
import { ProposalService } from '../../src/intake/proposal.service.js';
import { MongoProposalsRepository } from '../../src/intake/proposals.repository.js';
import { STRUCTURED_CALL } from '../../src/llm/llm.module.js';
import type { StructuredCall } from '../../src/llm/structured.js';
import { AppLogger } from '../../src/logging/logger.module.js';
import { ledgerM6Writes, migrateTelegramNotes } from '../../src/mongo/migrate-telegram-notes.js';
import { MongoLedger } from '../../src/record/ledger.js';
import { declareWrite, UndeclaredWriteError } from '../../src/record/provenance.js';
import { MongoEventsRepository } from '../../src/repositories/events.repository.js';
import { MongoOrganisationsRepository } from '../../src/repositories/organisations.repository.js';
import { MongoSpeakersRepository } from '../../src/repositories/speakers.repository.js';
import {
  MongoTelegramCursorRepository,
  MongoTelegramMessagesRepository,
  MongoTelegramNotesRepository,
} from '../../src/repositories/telegram.repository.js';
import { encodeAction, TelegramBot } from '../../src/telegram/bot.js';
import { listenLoopback } from '../../src/web/listen.js';
import { speakerInput } from '../support/fixtures.js';
import { ignoredTmpDir } from '../support/ignored-tmp.js';
import { FakeApi, msg, NULLS, OWNER, SEED } from '../support/intake-harness.js';
import { openTestMongo, type TestMongo } from '../support/mongo-test.js';

/** A message sent now: the app reads with the real clock, and a note over a day old is not acted on. */
const msgNow = (updateId: number, text: string) =>
  msg(updateId, text, OWNER, { date: Math.floor(Date.now() / 1000) });

/**
 * M7, against a real MongoDB and the real Nest app on 127.0.0.1: the page's API, its one write path, its guard, the
 * receipts it serves, pending state across restarts, the bot and the page on one queue, and the page itself.
 */

const X: NoteIntake = { ...NULLS, capacity: 'fits 60 people', venue_name: 'NORVELA' };

/** The model, replaced: a note reads as X; nothing else is read in these tests. */
const stubCall: StructuredCall = <T>(schema: z.ZodType<T>, _p: string, o: { node: string }) => {
  if (o.node !== 'note-intake') return Promise.reject(new Error(`no stub for ${o.node}`));
  return Promise.resolve({
    value: schema.parse(X),
    calls: [],
    model: { provider: 'ollama' as const, model: 'stub' },
  });
};

/** These tests send notes, never "... is published". */
const NO_PUBLICATIONS = { typed: () => Promise.resolve(undefined) };

const config = (uri: string, db: string): AppConfig =>
  parseEnv({
    NODE_ENV: 'test',
    PORT: '3000',
    MONGODB_URI: uri,
    MONGODB_DB: db,
    LOG_LEVEL: 'silent',
    EVENT_TIME_ZONE: 'Europe/Lisbon',
  });

interface Running {
  app: INestApplication;
  base: string;
  port: number;
  intake: ProposalService;
}

async function boot(mongo: TestMongo, root: string): Promise<Running> {
  const cfg = config(mongo.uri, mongo.dbName);
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule.register(cfg, new AppLogger(cfg), [], root)],
  })
    .overrideProvider(STRUCTURED_CALL)
    .useValue(stubCall)
    .compile();
  const app = moduleRef.createNestApplication({ logger: false });
  const addr = await listenLoopback(app, 0);
  return {
    app,
    base: `http://127.0.0.1:${String(addr.port)}`,
    port: addr.port,
    intake: app.get(ProposalService),
  };
}

// ---- who writes: every MongoDB write, and whether the intake service was running it --------------------------

const inService = new AsyncLocalStorage<true>();
const writes: { collection: string; inService: boolean }[] = [];
const WRITE_METHODS = [
  'insertOne',
  'insertMany',
  'updateOne',
  'updateMany',
  'replaceOne',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
  'deleteOne',
  'deleteMany',
  'bulkWrite',
] as const;
const SERVICE_ENTRIES = ['submitNote', 'submitReceipt', 'act', 'process', 'resumeStuck'] as const;
/** The functions the bot and the page call: the same objects, so a call through either is a call to these. */
const serviceCalls: { method: string; surface: string | undefined }[] = [];

beforeAll(() => {
  for (const m of WRITE_METHODS) {
    const original = Reflect.get(Collection.prototype, m) as (...a: unknown[]) => unknown;
    vi.spyOn(Collection.prototype, m).mockImplementation(function (
      this: Collection,
      ...a: unknown[]
    ) {
      writes.push({ collection: this.collectionName, inService: inService.getStore() === true });
      return original.apply(this, a);
    } as never);
  }
  for (const m of SERVICE_ENTRIES) {
    const original = Reflect.get(ProposalService.prototype, m) as (
      ...a: unknown[]
    ) => Promise<unknown>;
    vi.spyOn(ProposalService.prototype, m).mockImplementation(function (
      this: ProposalService,
      ...a: unknown[]
    ) {
      const first = a[0] as { surface?: string } | undefined;
      const surface = m === 'act' ? (a[3] as string) : first?.surface;
      serviceCalls.push({ method: m, surface });
      return inService.run(true, () => original.apply(this, a));
    } as never);
  }
});

/** fetch() does not let a caller set Host: a plain request does, as a rebinding page's would arrive. */
const statusWithHost = (r: Running, path: string, host: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port: r.port, path, headers: { Host: host } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end();
  });

const raw = async (r: Running, path: string, init: RequestInit = {}) =>
  await fetch(r.base + path, init);
const getJson = async <T = unknown>(r: Running, path: string): Promise<T> =>
  (await (await raw(r, path)).json()) as T;
const postJson = async (r: Running, path: string, body: unknown, origin = r.base) =>
  await raw(r, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify(body),
  });

async function until<T>(fn: () => Promise<T | undefined>, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((res) => setTimeout(res, 25));
  }
}

const seedEvent = async (mongo: TestMongo, over: Record<string, unknown> = {}) =>
  await declareWrite(SEED, () =>
    new EventAdmin(new MongoEventsRepository(mongo.db), 'Europe/Lisbon').create({
      title: 'Vector search in production',
      phase: 'planning',
      date: '2027-02-23T18:30:00.000Z',
      coHostOrganisationIds: [],
      agenda: [],
      notes: 'NORVELA offered the room',
      ...over,
    }),
  );

const viewOf = (b: unknown) =>
  (b as { view: { id: string; version: number; state: string; text: string } }).view;

describe('M7: the page over the intake service, on 127.0.0.1', () => {
  let mongo: TestMongo;
  let root: string;
  let r: Running;
  beforeAll(async () => {
    mongo = await openTestMongo();
    root = dirname(ignoredTmpDir('web-'));
    r = await boot(mongo, root);
  });
  afterAll(async () => {
    await r.app.close();
    await mongo.close();
  });

  // ---- serving --------------------------------------------------------------------------------------------

  it('listens on 127.0.0.1 only: not ::1, not any other address of this machine', async () => {
    expect((r.app.getHttpServer() as { address(): { address: string } }).address().address).toBe(
      '127.0.0.1',
    );
    const others = Object.values(networkInterfaces())
      .flat()
      .filter((a): a is NonNullable<typeof a> => a !== undefined && a.address !== '127.0.0.1')
      .map((a) => a.address);
    for (const host of ['::1', ...others]) {
      const reached = await new Promise<boolean>((resolve) => {
        const s = connect({ host, port: r.port, timeout: 1000 });
        s.once('connect', () => {
          s.destroy();
          resolve(true);
        });
        s.once('error', () => {
          resolve(false);
        });
        s.once('timeout', () => {
          s.destroy();
          resolve(false);
        });
      });
      expect({ host, reached }).toEqual({ host, reached: false });
    }
  });

  it('a request for another host name is refused (DNS rebinding), on every route', async () => {
    for (const path of ['/', '/api/events', '/health/live', '/nowhere'])
      expect({
        path,
        status: await statusWithHost(r, path, `evil.example:${String(r.port)}`),
      }).toEqual({
        path,
        status: 421,
      });
    expect(await statusWithHost(r, '/api/events', `127.0.0.1:${String(r.port)}`)).toBe(200);
    expect(await statusWithHost(r, '/api/events', `localhost:${String(r.port)}`)).toBe(200);
    expect(await statusWithHost(r, '/api/events', '127.0.0.1:1')).toBe(421);
  });

  it('a write from another origin, or not as JSON, is refused before any route; no CORS header is ever set', async () => {
    const before = writes.length;
    const foreign = await postJson(
      r,
      '/api/notes',
      { text: 'x', clientId: 'abcdefgh1' },
      'https://evil.example',
    );
    expect(foreign.status).toBe(403);
    const noOrigin = await raw(r, '/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'x', clientId: 'abcdefgh2' }),
    });
    expect(noOrigin.status).toBe(403);
    const form = await raw(r, '/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Origin: r.base },
      body: '{"text":"x","clientId":"abcdefgh3"}',
    });
    expect(form.status).toBe(403);
    expect(foreign.headers.get('access-control-allow-origin')).toBeNull();
    expect(writes.length).toBe(before);
  });

  it('the page is served with a CSP that allows only its own inline script and style', async () => {
    const res = await raw(r, '/');
    expect(res.status).toBe(200);
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toMatch(/script-src 'sha256-[^']+'/);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  // ---- empty -------------------------------------------------------------------------------------------

  it('with nothing in MongoDB: no events, an empty queue, an empty feed', async () => {
    expect(await getJson(r, '/api/events')).toEqual([]);
    expect(await getJson(r, '/api/queue')).toEqual({ proposals: [] });
    expect(await getJson(r, '/api/feed')).toEqual([]);
    expect((await raw(r, '/api/events/aaaaaaaaaaaaaaaaaaaaaaaa')).status).toBe(404);
  });

  // ---- reading writes nothing; writing goes through the service only ------------------------------------

  it('every GET writes nothing (not even a folder); every POST writes only inside the intake service', async () => {
    const e = await seedEvent(mongo, { title: 'Reads and writes' });
    const id = e._id;
    const gets = [
      '/',
      '/api/events',
      `/api/events/${id}`,
      `/api/events/${id}/brief`,
      `/api/events/${id}/readiness`,
      `/api/events/${id}/expenses`,
      `/api/events/${id}/feed`,
      `/api/events/${id}/expenses/1/receipt`,
      `/api/events/${id}/orphans/1`,
      '/api/feed',
      '/api/queue',
      '/api/waiting',
      '/health/live',
    ];
    const before = writes.length;
    for (const g of gets) {
      const res = await raw(r, g);
      expect({
        g,
        status: res.status,
        body: res.status >= 500 ? await res.text() : '',
      }).toMatchObject({ g, body: '' });
    }
    expect(writes.slice(before)).toEqual([]);
    expect(existsSync(join(root, 'private', 'events', id))).toBe(false);

    const mark = writes.length;
    const note = await postJson(r, '/api/notes', {
      text: 'NORVELA fits 60 people',
      clientId: 'rw-note-0001',
    });
    expect(note.status).toBe(200);
    const pid = viewOf(await note.json()).id;
    const pending = await until(async () => {
      const q = await getJson<{ proposals: unknown[] }>(r, '/api/queue');
      const v = q.proposals.map(viewOf).find((x) => x.id === pid);
      return v && v.state === 'pending' ? v : undefined;
    });
    const act = await postJson(r, `/api/proposals/${pid}/actions`, {
      action: { t: 'answer', question: 0, option: 1 },
      version: pending.version,
    });
    expect(act.status).toBe(200);
    const after = writes.slice(mark);
    expect(after.length).toBeGreaterThan(0);
    expect(after.filter((w) => !w.inService)).toEqual([]);
    // The page's writes were these service calls, the ones the bot makes.
    expect(serviceCalls.filter((c) => c.surface === 'web').map((c) => c.method)).toEqual(
      expect.arrayContaining(['submitNote', 'act']),
    );
  });

  it('the page and the bot call the same service functions; a note from either is one queue', async () => {
    const intake = r.app.get(ProposalService);
    const api = new FakeApi();
    const bot = new TelegramBot({
      api,
      cursor: new MongoTelegramCursorRepository(mongo.db),
      messages: new MongoTelegramMessagesRepository(mongo.db),
      intake,
      publications: NO_PUBLICATIONS,
      ownerChatId: OWNER,
      now: () => new Date(),
      log: () => undefined,
    });
    const mark = serviceCalls.length;
    await bot.handle(msg(500, 'NORVELA fits 60 people'));
    expect(serviceCalls.slice(mark).map((c) => `${c.method}:${String(c.surface)}`)).toEqual(
      expect.arrayContaining(['submitNote:telegram', 'process:undefined']),
    );
    // The bot's note is on the page, with the same words and the same buttons.
    const q = await getJson<{
      proposals: { view: { id: string; text: string; actions: { label: string }[][] } }[];
    }>(r, '/api/queue');
    const fromPhone = q.proposals.find((p) => p.view.text === api.sent.at(-1)?.text);
    expect(fromPhone).toBeDefined();
    expect(fromPhone?.view.actions.flat().map((a) => a.label)).toEqual(
      api.sent
        .at(-1)
        ?.keyboard?.flat()
        .map((b) => b.text),
    );
  });

  // ---- one queue: confirmed on one surface, gone from the other ------------------------------------------

  it('confirmed and written on the page: gone from the queue, and the Telegram message loses its buttons', async () => {
    await mongo.db.collection('proposals').deleteMany({});
    const intake = r.app.get(ProposalService);
    const api = new FakeApi();
    const bot = new TelegramBot({
      api,
      cursor: new MongoTelegramCursorRepository(mongo.db),
      messages: new MongoTelegramMessagesRepository(mongo.db),
      intake,
      publications: NO_PUBLICATIONS,
      ownerChatId: OWNER,
      now: () => new Date(),
      log: () => undefined,
    });
    await bot.handle(msgNow(600, 'NORVELA fits 60 people'));
    const id = (await new MongoProposalsRepository(mongo.db).list())[0]?._id ?? '';
    const step = async (action: unknown) => {
      const v = (await intake.get(id))?.version ?? 0;
      return await postJson(r, `/api/proposals/${id}/actions`, { action, version: v });
    };
    await step({ t: 'answer', question: 0, option: 1 });
    const fields = ((await intake.get(id))?.payload as NotePayload).fields;
    await step({ t: 'toggle', field: fields.findIndex((f) => f.key === 'capacity'), to: true });
    const w = await step({ t: 'write' });
    expect(viewOf(await w.json()).state).toBe('written');
    const open = await getJson<{ proposals: { view: { id: string; settled: boolean } }[] }>(
      r,
      '/api/queue',
    );
    expect(open.proposals.filter((p) => !p.view.settled)).toEqual([]);
    await bot.syncOnce(new Date(Date.now() - 60_000).toISOString());
    const last = api.edits.at(-1);
    expect(last?.text).toContain('on the page');
    expect(last?.keyboard ?? []).toEqual([]);
  });

  // ---- receipts: only from the event's own folder ---------------------------------------------------------

  it('a receipt path that resolves outside the event’s folder is refused; one inside is served; no route takes a path', async () => {
    const e = await seedEvent(mongo, { title: 'Receipts' });
    const other = await seedEvent(mongo, { title: 'Another event' });
    const dir = join(root, 'private', 'events', e._id, 'receipts');
    const otherDir = join(root, 'private', 'events', other._id, 'receipts');
    mkdirSync(dir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(dir, 'ok.pdf'), '%PDF-1.4 inside\n');
    writeFileSync(join(dir, 'orphan.pdf'), '%PDF-1.4 orphan\n');
    writeFileSync(join(root, 'outside.pdf'), '%PDF-1.4 outside\n');
    writeFileSync(join(otherDir, 'theirs.pdf'), '%PDF-1.4 theirs\n');
    symlinkSync(join(root, 'outside.pdf'), join(dir, 'link.pdf'));
    const line = (path: string): ExpenseLine => ({
      date: '2027-02-23',
      merchant: 'X LDA',
      description: 'pizzas',
      category: 'food_beverage',
      currency: 'EUR',
      amountCents: 100,
      reimbursable: true,
      receipt: { path, lines: [], printedTotal: '1,00', read: 'text_layer' },
    });
    const rel = `private/events/${e._id}/receipts`;
    await declareWrite(SEED, () =>
      new EventAdmin(new MongoEventsRepository(mongo.db), 'Europe/Lisbon').patch(e._id, {
        expenses: [
          line(`${rel}/ok.pdf`),
          line(`${rel}/../../../../outside.pdf`),
          line(join(root, 'outside.pdf')),
          line(`private/events/${other._id}/receipts/theirs.pdf`),
          line(`${rel}/link.pdf`),
          line(`${rel}/missing.pdf`),
        ],
      }),
    );
    const ok = await raw(r, `/api/events/${e._id}/expenses/1/receipt`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('application/pdf');
    expect(ok.headers.get('content-security-policy')).toContain('sandbox');
    expect(await ok.text()).toContain('inside');
    for (const n of [2, 3, 4, 5, 6]) {
      const res = await raw(r, `/api/events/${e._id}/expenses/${String(n)}/receipt`);
      expect({ n, status: res.status }).toEqual({ n, status: 404 });
      expect(await res.text()).not.toContain('%PDF');
    }
    const x = await getJson<{
      lines: { receipt: { servable: boolean } }[];
      orphans: { name: string }[];
    }>(r, `/api/events/${e._id}/expenses`);
    expect(x.lines.map((l) => l.receipt.servable)).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
    // The orphan is opened by its place in the server's own listing, never by a name.
    expect(x.orphans.map((o) => o.name)).toEqual(['orphan.pdf']);
    expect(await (await raw(r, `/api/events/${e._id}/orphans/1`)).text()).toContain('orphan');
    expect((await raw(r, `/api/events/${e._id}/orphans/2`)).status).toBe(404);
    // A path in the URL is not a route at all.
    expect((await raw(r, `/api/events/${e._id}/receipts/..%2F..%2F..%2Foutside.pdf`)).status).toBe(
      404,
    );
  });

  it('an expense line with no receipt shows why, or that no reason is recorded', async () => {
    const e = await seedEvent(mongo, { title: 'Cash' });
    const line: ExpenseLine = {
      date: '2027-02-23',
      merchant: 'X LDA',
      description: 'pizzas',
      category: 'food_beverage',
      currency: 'EUR',
      amountCents: 100,
      reimbursable: true,
    };
    await declareWrite(SEED, () =>
      new EventAdmin(new MongoEventsRepository(mongo.db), 'Europe/Lisbon').patch(e._id, {
        expenses: [{ ...line, noReceiptReason: 'paid cash, no receipt issued' }, line],
      }),
    );
    const text = (await renderPage(r, `#/event/${e._id}/expenses`))
      .map((el) => el.textContent)
      .join('\n');
    expect(text).toContain('paid cash, no receipt issued');
    expect(text).toContain('no reason recorded');
  });

  it('a receipt cancelled or failed stays in private/events/_inbox/ and is listed with the orphans, never one still in the queue', async () => {
    const e = await seedEvent(mongo, { title: 'Inbox receipts' });
    const other = await seedEvent(mongo, { title: 'Not this one' });
    const inbox = join(root, 'private', 'events', '_inbox');
    mkdirSync(inbox, { recursive: true });
    const proposals = new MongoProposalsRepository(mongo.db);
    const file = async (
      name: string,
      p?: { state: 'cancelled' | 'failed' | 'pending'; eventId?: string },
    ): Promise<void> => {
      writeFileSync(join(inbox, name), `%PDF-1.4 ${name}\n`);
      if (!p) return;
      await proposals.insert({
        producer: 'receipt',
        state: p.state,
        ...(p.eventId ? { eventId: p.eventId } : {}),
        origin: { surface: 'web', clientId: `inbox-${name}` },
        payload: {
          kind: 'receipt',
          receivedAt: '2026-12-16T10:00:00.000Z',
          mime: 'application/pdf',
          file: `private/events/_inbox/${name}`,
          sha256: 'a'.repeat(64),
          flags: [],
          candidates: [],
          confirmed: false,
        },
        history: [],
      });
    };
    try {
      await file('a-cancelled.pdf', { state: 'cancelled', eventId: e._id });
      await file('b-failed-no-event.pdf', { state: 'failed' });
      await file('c-pending.pdf', { state: 'pending', eventId: e._id });
      await file('d-cancelled-other.pdf', { state: 'cancelled', eventId: other._id });
      await file('e-no-proposal.pdf');
      symlinkSync(join(root, 'outside.pdf'), join(inbox, 'f-link.pdf'));
      const x = await getJson<{ orphans: { n: number; name: string; where: string }[] }>(
        r,
        `/api/events/${e._id}/expenses`,
      );
      expect(x.orphans).toEqual([
        { n: 1, name: 'a-cancelled.pdf', where: 'inbox' },
        { n: 2, name: 'b-failed-no-event.pdf', where: 'inbox_no_event' },
        { n: 3, name: 'e-no-proposal.pdf', where: 'inbox_no_event' },
      ]);
      expect(await (await raw(r, `/api/events/${e._id}/orphans/1`)).text()).toContain(
        'a-cancelled',
      );
      expect((await raw(r, `/api/events/${e._id}/orphans/4`)).status).toBe(404);
      // A proposal whose file is gone says what became of it, not only that it is not found.
      const cancelled = (await proposals.list()).find(
        (p) => p.payload.kind === 'receipt' && p.payload.file.endsWith('d-cancelled-other.pdf'),
      );
      const held = join(inbox, 'd-cancelled-other.pdf');
      renameSync(held, join(root, 'aside.pdf'));
      const gone = await raw(r, `/api/proposals/${cancelled?._id ?? ''}/receipt`);
      expect(gone.status).toBe(404);
      expect(await gone.text()).toContain('the staging policy did not remove it');
      renameSync(join(root, 'aside.pdf'), held);
      const y = await getJson<{ orphans: { name: string }[] }>(
        r,
        `/api/events/${other._id}/expenses`,
      );
      expect(y.orphans.map((o) => o.name)).toEqual([
        'd-cancelled-other.pdf',
        'b-failed-no-event.pdf',
        'e-no-proposal.pdf',
      ]);
      // The page shows them, and says where each lies.
      const text = (await renderPage(r, `#/event/${e._id}/expenses`))
        .map((el) => el.textContent)
        .join('\n');
      expect(text).toContain('a-cancelled.pdf');
      expect(text).toContain('sent for this event, cancelled or failed');
      expect(text).toContain('in the inbox for no event');
      expect(text).not.toContain('c-pending.pdf');
    } finally {
      rmSync(inbox, { recursive: true, force: true });
    }
  });

  // ---- publishing: what waits, and the one write that is not a proposal ---------------------------------

  it('what waits across all events, then the one route that marks it published; nothing else changes', async () => {
    const pubs = r.app.get(Publications);
    const mk = async (title: string, date: string) => {
      const e = await seedEvent(mongo, { title, date, venue: { mode: 'virtual' } });
      const sp = await declareWrite(SEED, () =>
        new MongoSpeakersRepository(mongo.db).insert(
          speakerInput({
            name: `Speaker of ${title}`,
            emails: [],
            perEvent: [
              { eventId: e._id, status: 'confirmed', updatedAt: '2026-12-01T00:00:00.000Z' },
            ],
          }),
        ),
      );
      return await declareWrite(SEED, () =>
        new EventAdmin(new MongoEventsRepository(mongo.db), 'Europe/Lisbon').patch(e._id, {
          speakers: [{ speakerId: sp._id, title: 'T' }],
        }),
      );
    };
    const feb = await mk('Waits in February', '2098-02-23T18:00:00.000Z');
    const mar = await mk('Waits in March', '2098-03-23T18:00:00.000Z');
    const ctx = (e: Event) => pubs['d'].context(e);
    await pubs.handOver(await ctx(mar), { output: 'announcement', text: 'Come in March' }, 'test');
    await pubs.handOver(await ctx(feb), { output: 'listing', text: 'The page' }, 'test');
    const { items } = await getJson<{ items: WaitingItem[] }>(r, '/api/waiting');
    expect(items.map((i) => [i.event, i.output, i.state, i.text])).toEqual([
      ['Waits in February', 'listing', 'produced', 'The page'],
      ['Waits in March', 'announcement', 'produced', 'Come in March'],
    ]);

    const path = `/api/events/${mar._id}/published`;
    const before = await new MongoEventsRepository(mongo.db).findById(mar._id);
    const proposals = await mongo.db.collection('proposals').countDocuments();
    const mark = writes.length;
    const ok = await postJson(r, path, {
      output: 'announcement',
      url: 'https://example.org/p/1',
      at: '2026-12-01T10:00:00Z',
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      written: true,
      state: 'done',
      url: 'https://example.org/p/1',
    });
    expect(new Set(writes.slice(mark).map((w) => w.collection))).toEqual(
      new Set(['events', 'record_changes']),
    );
    expect(await mongo.db.collection('proposals').countDocuments()).toBe(proposals);
    const after = await new MongoEventsRepository(mongo.db).findById(mar._id);
    const facts = (e: Event | null) => ({
      ...e,
      produced: 0,
      handovers: 0,
      version: 0,
      updatedAt: 0,
    });
    expect(facts(after)).toEqual(facts(before));
    expect(after?.produced).toMatchObject([
      { output: 'announcement', on: '2026-12-01T10:00:00.000Z', url: 'https://example.org/p/1' },
    ]);
    const left = await getJson<{ items: WaitingItem[] }>(r, '/api/waiting');
    expect(left.items.map((i) => i.event)).toEqual(['Waits in February']);

    // Narrow: no other output, no other field, no other scheme, no other origin.
    const quiet = writes.length;
    const url = 'https://example.org/p/2';
    for (const [body, status] of [
      [{ output: 'event_deck', url }, 400],
      [{ output: 'announcement', url, title: 'Renamed' }, 400],
      [{ output: 'announcement', url, date: '2099-01-01' }, 400],
      [{ output: 'announcement' }, 400],
      [{ output: 'announcement', url: 'javascript:alert(1)' }, 422],
      [{ output: 'speaker_post', url }, 422],
    ] as const)
      expect({ body, status: (await postJson(r, path, body)).status }).toEqual({ body, status });
    expect(
      (await postJson(r, path, { output: 'announcement', url }, 'https://evil.example')).status,
    ).toBe(403);
    const nobody = `/api/events/${'a'.repeat(24)}/published`;
    expect((await postJson(r, nobody, { output: 'announcement', url })).status).toBe(404);
    expect(writes.length).toBe(quiet);
    const page = await renderPage(r, `#/event/${feb._id}/readiness`);
    expect(page.some((el) => el.textContent === 'produced, not published')).toBe(true);
  });

  // ---- provenance --------------------------------------------------------------------------------------

  it('an event whose values have no recorded source: returned with source null and counted; a written one has its source', async () => {
    const e = await seedEvent(mongo, {
      title: 'February meetup',
      capacity: { value: 60 },
      city: 'Lisbon',
    });
    // As before M7: nothing in the ledger says where these values came from.
    await mongo.db.collection('record_changes').deleteMany({ entityId: e._id });
    await declareWrite(
      {
        via: 'typed',
        source: { kind: 'typed', command: 'npm run event -- set x --field endTime --value 22:00' },
      },
      () =>
        new EventAdmin(new MongoEventsRepository(mongo.db), 'Europe/Lisbon').patch(e._id, {
          endTime: '22:00',
        }),
    );
    const v = await getJson<{
      unsourced: number;
      groups: {
        title: string;
        rows: {
          path: string;
          display: string | null;
          source: { tag: string; detail: string } | null;
        }[];
      }[];
    }>(r, `/api/events/${e._id}`);
    const rows = v.groups.flatMap((g) => g.rows);
    const at = (p: string) => rows.find((x) => x.path === p);
    expect(at('capacity')).toMatchObject({ display: '60', source: null });
    expect(at('city')).toMatchObject({ display: 'Lisbon', source: null });
    expect(at('endTime')?.source).toMatchObject({
      tag: 'typed by you',
      detail: 'npm run event -- set x --field endTime --value 22:00',
    });
    expect(at('theme')).toMatchObject({ display: null, source: null });
    expect(v.unsourced).toBeGreaterThanOrEqual(4);
    // And the page itself marks them: run its script against this server.
    const page = await renderPage(r, `#/event/${e._id}`);
    const marked = page.find((el) => el.className === 'val nosrc' && el.textContent === '60');
    expect(marked).toBeDefined();
    expect(
      page.filter((el) => el.className === 'tag none' && el.textContent === 'no source').length,
    ).toBe(v.unsourced);
    const sourced = page.find((el) => el.className === 'val' && el.textContent === '22:00');
    expect(sourced).toBeDefined();
  });

  it('a cancelled event: no readiness counts in the list, and its screen says what `event -- missing` says', async () => {
    const e = await seedEvent(mongo, { title: 'Called off', phase: 'cancelled' });
    const rows = await getJson<{ id: string; readiness: unknown }[]>(r, '/api/events');
    expect(rows.find((x) => x.id === e._id)?.readiness).toEqual({
      blocked: 0,
      ready: 0,
      produced: 0,
      outdated: 0,
      live: 0,
      done: 0,
    });
    const rd = await getJson<{ items: unknown[]; text: string }>(
      r,
      `/api/events/${e._id}/readiness`,
    );
    expect(rd).toEqual({ items: [], text: 'This event is cancelled: nothing is owed for it.' });
    const page = await renderPage(r, `#/event/${e._id}/readiness`);
    expect(page.some((el) => el.textContent === rd.text)).toBe(true);
    const list = await renderPage(r, '#/events');
    const row = list.find((el) => el.tag === 'tr' && el.textContent.includes('Called off'));
    expect(row).toBeDefined();
    expect(row?.textContent).not.toMatch(/blocked|ready/);
  });

  it('an event with almost nothing renders: groups of "(empty)", every consumer blocked, no lines', async () => {
    const e = await declareWrite(SEED, () =>
      new EventAdmin(new MongoEventsRepository(mongo.db), 'Europe/Lisbon').create({
        title: 'Bare',
        phase: 'planning',
        coHostOrganisationIds: [],
        agenda: [],
      }),
    );
    const v = await getJson<{ groups: { rows: { display: string | null }[] }[] }>(
      r,
      `/api/events/${e._id}`,
    );
    expect(
      v.groups
        .flatMap((g) => g.rows)
        .filter((x) => x.display !== null)
        .map((x) => x.display),
    ).toEqual(['Bare', 'planning']);
    const rd = await getJson<{ items: { state: string }[] }>(r, `/api/events/${e._id}/readiness`);
    expect(rd.items.every((i) => i.state === 'blocked')).toBe(true);
    const x = await getJson<{ lines: unknown[]; orphans: unknown[] }>(
      r,
      `/api/events/${e._id}/expenses`,
    );
    expect(x).toMatchObject({ lines: [], orphans: [] });
    const page = await renderPage(r, `#/event/${e._id}`);
    expect(page.some((el) => el.textContent === '(empty)')).toBe(true);
  });
});

describe('M7: pending state lives in MongoDB, not in a process', () => {
  let mongo: TestMongo;
  let root: string;
  beforeAll(async () => {
    mongo = await openTestMongo();
    root = dirname(ignoredTmpDir('restart-'));
  });
  afterAll(async () => {
    await mongo.close();
  });

  const botOn = (intake: ProposalService, api: FakeApi) =>
    new TelegramBot({
      api,
      cursor: new MongoTelegramCursorRepository(mongo.db),
      messages: new MongoTelegramMessagesRepository(mongo.db),
      intake,
      publications: NO_PUBLICATIONS,
      ownerChatId: OWNER,
      now: () => new Date(),
      log: () => undefined,
    });

  it('a note half-answered survives restarting the bot and the app; it is finished on the other surface', async () => {
    const e = await seedEvent(mongo);
    const first = await boot(mongo, root);
    const api1 = new FakeApi();
    await botOn(first.intake, api1).handle(msgNow(1, 'NORVELA fits 60 people'));
    const id = (await new MongoProposalsRepository(mongo.db).list())[0]?._id ?? '';
    const v1 = (await first.intake.get(id))?.version ?? 0;
    await botOn(first.intake, api1).handle({
      update_id: 2,
      callback_query: {
        id: 'q2',
        from: { id: OWNER },
        message: { message_id: 1, chat: { id: OWNER, type: 'private' } },
        data: encodeAction(id, { t: 'answer', question: 0, option: 1 }, v1),
      },
    });
    await first.app.close();

    // Another app, another bot: the same note, at the same step.
    const second = await boot(mongo, root);
    const q = await getJson<{
      proposals: { view: { id: string; version: number; text: string } }[];
    }>(second, '/api/queue');
    const shown = q.proposals.find((p) => p.view.id === id)?.view;
    expect(shown?.text).toContain('from your words: "fits 60 people"');
    const fields = ((await second.intake.get(id))?.payload as NotePayload).fields;
    const i = fields.findIndex((f) => f.key === 'capacity');
    await postJson(second, `/api/proposals/${id}/actions`, {
      action: { t: 'toggle', field: i, to: true },
      version: shown?.version,
    });
    const api2 = new FakeApi();
    const bot2 = botOn(second.intake, api2);
    const v = (await second.intake.get(id))?.version ?? 0;
    await bot2.handle({
      update_id: 3,
      callback_query: {
        id: 'q3',
        from: { id: OWNER },
        message: { message_id: 1, chat: { id: OWNER, type: 'private' } },
        data: encodeAction(id, { t: 'write' }, v),
      },
    });
    expect(api2.answers.at(-1)).toBe('Written.');
    const after = await new MongoEventsRepository(mongo.db).findById(e._id);
    expect(after?.capacity?.value).toBe(60);
    // The ledger says where it came from: the span of the note.
    const ledger = await new MongoLedger(mongo.db).forEntity('event', e._id);
    const cap = ledger.flatMap((x) => x.changes).find((c) => c.path === 'capacity.value');
    expect(cap?.source).toMatchObject({
      kind: 'note',
      proposalId: id,
      quote: 'fits 60 people',
      surface: 'telegram',
    });
    await second.app.close();
  });

  it('a note sent on the page while the app was mid-read is read when the app starts again', async () => {
    const proposals = new MongoProposalsRepository(mongo.db);
    const stuck = await proposals.insert({
      producer: 'note',
      state: 'reading',
      origin: { surface: 'web', clientId: 'stuck-note-0001' },
      payload: {
        kind: 'note',
        text: 'NORVELA fits 60 people',
        receivedAt: new Date().toISOString(),
        candidates: [],
        fields: [],
        notes: [],
      },
      history: [],
    });
    const app = await boot(mongo, root);
    // Older than the 30-second grace: as if the process stopped long ago.
    expect(await app.intake.resumeStuck(-1)).toBeGreaterThanOrEqual(1);
    expect((await proposals.findById(stuck._id))?.state).toBe('pending');
    await app.app.close();
  });
});

describe('M7: the record refuses an undeclared write (MongoDB)', () => {
  let mongo: TestMongo;
  beforeAll(async () => {
    mongo = await openTestMongo();
  });
  afterAll(async () => {
    await mongo.close();
  });

  it('no declaration: refused, nothing written; a path the declaration does not cover: refused, nothing written', async () => {
    const events = new MongoEventsRepository(mongo.db);
    await expect(
      events.insert({ title: 'x', phase: 'idea', coHostOrganisationIds: [], agenda: [] }),
    ).rejects.toBeInstanceOf(UndeclaredWriteError);
    expect(await events.count()).toBe(0);
    const e = await declareWrite(SEED, () =>
      events.insert({ title: 'x', phase: 'idea', coHostOrganisationIds: [], agenda: [] }),
    );
    await expect(
      declareWrite({ via: 'note', byPath: { city: { kind: 'typed', command: 'typed' } } }, () =>
        events.updateById(e._id, { city: 'Lisbon', endTime: '22:00' }, e.version),
      ),
    ).rejects.toBeInstanceOf(UndeclaredWriteError);
    expect((await events.findById(e._id))?.version).toBe(1);
    const ledger = await new MongoLedger(mongo.db).forEntity('event', e._id);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.changes.map((c) => c.path).sort()).toEqual(['agenda', 'phase', 'title']);
  });
});

describe('M7: M6 notes become proposals', () => {
  let mongo: TestMongo;
  beforeAll(async () => {
    mongo = await openTestMongo();
  });
  afterAll(async () => {
    await mongo.close();
  });

  it('pending and written notes are copied once; a pending one is redrawn on Telegram with the new buttons', async () => {
    const e = await seedEvent(mongo);
    const notes = new MongoTelegramNotesRepository(mongo.db);
    await notes.insert({
      updateId: 10,
      chatId: OWNER,
      messageId: 10,
      text: 'NORVELA fits 60 people',
      receivedAt: new Date().toISOString(),
      state: 'pending',
      eventId: e._id,
      baseVersion: e.version,
      candidates: [],
      fields: [
        {
          key: 'capacity',
          span: 'fits 60 people',
          value: '60',
          display: 'capacity: 60',
          confirmed: false,
        },
      ],
      notes: [],
      replyMessageId: 77,
    });
    await notes.insert({
      updateId: 11,
      chatId: OWNER,
      messageId: 11,
      text: 'Old note',
      receivedAt: new Date().toISOString(),
      state: 'written',
      candidates: [],
      fields: [],
      notes: [],
      writtenAt: new Date().toISOString(),
    });
    const dry = await migrateTelegramNotes(mongo.db, { write: false });
    expect(dry.migrated).toHaveLength(2);
    expect(await new MongoProposalsRepository(mongo.db).list()).toEqual([]);
    const done = await migrateTelegramNotes(mongo.db, { write: true });
    expect(done.migrated.map((m) => m.state).sort()).toEqual(['pending', 'written']);
    expect((await migrateTelegramNotes(mongo.db, { write: true })).skipped).toBe(2);
    expect(await notes.count()).toBe(2);
    const root = dirname(ignoredTmpDir('migrated-'));
    const app = await boot(mongo, root);
    const api = new FakeApi();
    const bot = new TelegramBot({
      api,
      cursor: new MongoTelegramCursorRepository(mongo.db),
      messages: new MongoTelegramMessagesRepository(mongo.db),
      intake: app.intake,
      publications: NO_PUBLICATIONS,
      ownerChatId: OWNER,
      now: () => new Date(),
      log: () => undefined,
    });
    await bot.syncOnce(new Date(Date.now() - 60_000).toISOString());
    expect(api.edits.map((x) => x.id)).toEqual([77]);
    expect(api.edits[0]?.text).toContain('☐ capacity: 60');
    await app.app.close();
  });

  it('a written M6 note goes in the ledger only from what it recorded, and only if the event has not changed since', async () => {
    const orgs = new MongoOrganisationsRepository(mongo.db);
    const org = await declareWrite(SEED, () =>
      orgs.insert({
        name: 'Lisbon Python User Group',
        kind: 'user_group',
        contacts: [],
        history: [],
      }),
    );
    const e = await seedEvent(mongo, { title: 'Unchanged since the note' });
    // M6 wrote before the ledger existed: straight to the collection, as the record holds it today.
    const m6Write = async (id: string, set: Record<string, unknown>) => {
      const at = new Date();
      await mongo.db
        .collection('events')
        .updateOne(
          { _id: new ObjectId(id) },
          { $set: { ...set, updatedAt: at }, $inc: { version: 1 } },
        );
      return at.toISOString();
    };
    const writtenAt = await m6Write(e._id, { coHostOrganisationIds: [new ObjectId(org._id)] });
    const moved = await seedEvent(mongo, { title: 'Changed since the note' });
    const notes = new MongoTelegramNotesRepository(mongo.db);
    const note = (eventId: string, baseVersion: number, writtenAt: string, n: number) =>
      notes.insert({
        updateId: 100 + n,
        chatId: OWNER,
        messageId: 100 + n,
        text: 'Lisbon Python User Group is co-hosting the February meetup',
        receivedAt: writtenAt,
        state: 'written',
        eventId,
        baseVersion,
        candidates: [],
        fields: [
          {
            key: 'coHost',
            span: 'Lisbon Python User Group',
            value: 'Lisbon Python User Group',
            display: 'co-host: Lisbon Python User Group',
            confirmed: true,
          },
          {
            key: 'capacity',
            span: 'room for 80',
            value: '80',
            display: 'capacity: 80',
            confirmed: false,
          },
        ],
        notes: [],
        writtenAt,
      });
    const good = await note(e._id, e.version, writtenAt, 1);
    // Written at version 1 -> 2, but the event has had another write since: nothing can be read back.
    await m6Write(moved._id, { coHostOrganisationIds: [new ObjectId(org._id)] });
    await m6Write(moved._id, { notes: 'later' });
    const stale = await note(moved._id, moved.version, new Date().toISOString(), 2);
    const ledger = new MongoLedger(mongo.db);

    const dry = await ledgerM6Writes(mongo.db, { write: false });
    expect(dry.recorded).toEqual([
      {
        noteId: good._id,
        eventId: e._id,
        versionAfter: 2,
        paths: [`coHostOrganisationIds.${org._id}`],
      },
    ]);
    expect(dry.skipped.find((x) => x.noteId === stale._id)?.why).toContain('changed after');
    const m6Entries = async (id: string) =>
      (await ledger.forEntity('event', id)).filter((x) => x.versionAfter > 1);
    expect(await m6Entries(e._id)).toEqual([]);

    await ledgerM6Writes(mongo.db, { write: true });
    const [entry, ...rest] = await m6Entries(e._id);
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      via: 'migration',
      versionBefore: 1,
      versionAfter: 2,
      at: writtenAt,
      changes: [
        {
          path: `coHostOrganisationIds.${org._id}`,
          after: org._id,
          source: { kind: 'telegram', noteId: good._id, quote: 'Lisbon Python User Group' },
        },
      ],
    });
    // Not the unconfirmed capacity; nothing before is claimed; nothing for the changed event.
    expect(entry?.changes[0]).not.toHaveProperty('before');
    expect(await m6Entries(moved._id)).toEqual([]);
    expect(
      (await ledgerM6Writes(mongo.db, { write: true })).skipped.find((x) => x.noteId === good._id)
        ?.why,
    ).toContain('already in the ledger');

    const root = dirname(ignoredTmpDir('m6-ledger-'));
    const app = await boot(mongo, root);
    const view = await getJson<{
      groups: { rows: { path: string; source: { kind: string; quote?: string } | null }[] }[];
    }>(app, `/api/events/${e._id}`);
    const row = view.groups
      .flatMap((g) => g.rows)
      .find((r) => r.path === `coHostOrganisationIds.${org._id}`);
    expect(row?.source).toMatchObject({ kind: 'telegram', quote: 'Lisbon Python User Group' });
    await app.app.close();
  });
});

// ---- the page's own script, run against the server, with just enough DOM to run it ------------------------

class FakeNode {
  parent: FakeEl | null = null;
  get textContent(): string {
    return '';
  }
}
class FakeText extends FakeNode {
  constructor(readonly text: string) {
    super();
  }
  override get textContent(): string {
    return this.text;
  }
}
class FakeEl extends FakeNode {
  children: FakeNode[] = [];
  attrs: Record<string, string> = {};
  className = '';
  value = '';
  files: unknown[] = [];
  constructor(
    readonly tag: string,
    private readonly all: FakeEl[],
  ) {
    super();
    all.push(this);
  }
  readonly classList = {
    add: (c: string) => {
      if (!this.className.split(' ').includes(c)) this.className = `${this.className} ${c}`.trim();
    },
    remove: (c: string) => {
      this.className = this.className
        .split(' ')
        .filter((x) => x !== c)
        .join(' ');
    },
    toggle: (c: string, on: boolean) => {
      if (on) this.classList.add(c);
      else this.classList.remove(c);
    },
  };
  append(...nodes: FakeNode[]): void {
    for (const n of nodes) {
      n.parent = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes: FakeNode[]): void {
    this.children = [];
    this.append(...nodes);
  }
  setAttribute(k: string, v: string): void {
    this.attrs[k] = v;
  }
  addEventListener(): void {}
  override get textContent(): string {
    return this.children.map((c) => c.textContent).join('');
  }
  override set textContent(v: string) {
    this.replaceChildren(new FakeText(v));
  }
  get id(): string | undefined {
    return this.attrs['id'];
  }
}

/** Runs web/index.html's script at `hash` against the running server; returns every element it built. */
async function renderPage(r: Running, hash: string): Promise<FakeEl[]> {
  const html = readFileSync(join(process.cwd(), 'web', 'index.html'), 'utf8');
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';
  const all: FakeEl[] = [];
  const fixed = Object.fromEntries(
    ['nav', 'banner', 'main', 'pop'].map((id) => [id, new FakeEl('div', all)]),
  );
  const document = {
    createElement: (t: string) => new FakeEl(t, all),
    createTextNode: (t: string) => new FakeText(t),
    getElementById: (id: string) => fixed[id] ?? all.find((e) => e.id === id) ?? null,
  };
  // The page's own inline script, the code under test, run as the browser would run it.
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const run = new Function(
    'document',
    'window',
    'location',
    'fetch',
    'Node',
    'setInterval',
    'clearInterval',
    script,
  ) as (...a: unknown[]) => void;
  run(
    document,
    { addEventListener: () => undefined },
    { hash },
    (url: string, init?: RequestInit) => fetch(r.base + url, init),
    FakeNode,
    () => 0,
    () => undefined,
  );
  const main = fixed['main'];
  await until(() => Promise.resolve((main?.children.length ?? 0) > 0 ? true : undefined));
  return all;
}
