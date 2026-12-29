import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, {
  DRAIN_BATCH,
  MAX_BODY_BYTES,
  MAX_HELD,
  Relay,
  type DurableObjectStateLike,
  type Env,
  type RelaySocket,
} from '../../relay/src/worker.js';
import {
  RelayClient,
  RelayHealth,
  RelayReceiver,
  evictedNotice,
  type DrainResult,
  type Evicted,
  type SocketLike,
} from '../../src/telegram/relay.js';
import { HttpTelegramApi, type TgUpdate } from '../../src/telegram/telegram-api.js';

/** Cloudflare's auto-response pair, which Node does not have. */
(globalThis as Record<string, unknown>).WebSocketRequestResponsePair = class {
  constructor(
    readonly request: string,
    readonly response: string,
  ) {}
};

const NONE = { total: 0, untold: 0, untold_from: null, untold_to: null };
const EMPTY: DrainResult = { updates: [], held: 0, newest: null, evicted: NONE, cap: MAX_HELD };

const SECRET = 'webhook_secret-'.padEnd(40, 'x');
const TOKEN = 'drain-token-'.padEnd(64, '0');
const BASE = 'https://relay.test';

class FakeCfSocket implements RelaySocket {
  sent: string[] = [];
  send(d: string): void {
    this.sent.push(d);
  }
  close(): void {
    // nothing
  }
}

/** The Worker and its Durable Object, in this process: the object's SQLite is node:sqlite. */
function relayHere() {
  const db = new DatabaseSync(':memory:');
  const sockets: FakeCfSocket[] = [];
  const ctx: DurableObjectStateLike = {
    storage: {
      sql: {
        exec(query: string, ...bindings: unknown[]) {
          const st = db.prepare(query);
          const args = bindings as SQLInputValue[];
          if (/^\s*SELECT/i.test(query) || /\bRETURNING\b/i.test(query)) {
            const rows = st.all(...args) as Record<string, unknown>[];
            return { toArray: () => rows };
          }
          st.run(...args);
          return { toArray: () => [] };
        },
      },
    },
    acceptWebSocket: (ws) => {
      sockets.push(ws as FakeCfSocket);
    },
    getWebSockets: () => sockets,
    setWebSocketAutoResponse: () => undefined,
  };
  const relay = new Relay(ctx, {});
  const env: Env = {
    RELAY: { idFromName: (n) => n, get: () => ({ fetch: (r) => relay.fetch(r) }) },
    TELEGRAM_WEBHOOK_SECRET: SECRET,
    RELAY_DRAIN_TOKEN: TOKEN,
  };
  const call = (path: string, init?: RequestInit): Promise<Response> =>
    worker.fetch(new Request(`${BASE}${path}`, init), env);
  const deliver = (u: object, secret: string | null = SECRET): Promise<Response> =>
    call('/telegram', {
      method: 'POST',
      headers: secret === null ? {} : { 'x-telegram-bot-api-secret-token': secret },
      body: JSON.stringify(u),
    });
  const drain = async (ack: number, token = TOKEN): Promise<Response> =>
    call('/drain', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ ack_through: ack }),
    });
  const held = (): number =>
    (db.prepare('SELECT COUNT(*) AS n FROM updates').get() as { n: number }).n;
  const fetchFn = ((input: string | URL | Request, init?: RequestInit) =>
    worker.fetch(new Request(input, init), env)) as typeof fetch;
  return { relay, env, call, deliver, drain, held, sockets, fetchFn, db };
}

const note = (id: number, text = `note ${String(id)}`): TgUpdate => ({
  update_id: id,
  message: { message_id: id, date: 1, chat: { id: 7, type: 'private' }, from: { id: 7 }, text },
});

describe('M10 relay Worker: dumb on purpose', () => {
  it('Telegram’s delivery is stored only with the right secret; 200 only once it is stored', async () => {
    const r = relayHere();
    expect((await r.deliver(note(1), null)).status).toBe(401);
    expect((await r.deliver(note(1), 'wrong')).status).toBe(401);
    expect(r.held()).toBe(0);
    expect((await r.deliver(note(1))).status).toBe(200);
    expect(r.held()).toBe(1);
  });

  it('stores the raw bytes, and a retried delivery once', async () => {
    const r = relayHere();
    const raw = '{"update_id":5,  "message":{"text":"Café — 60 people"}}';
    const post = () =>
      r.call('/telegram', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': SECRET },
        body: raw,
      });
    await post();
    await post();
    const d = (await (await r.drain(-1)).json()) as DrainResult;
    expect(d.updates.map((u) => u.body)).toEqual([raw]);
    expect(d.held).toBe(1);
  });

  it('refuses what is not an update, and anything too big', async () => {
    const r = relayHere();
    const post = (body: string) =>
      r.call('/telegram', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': SECRET },
        body,
      });
    expect((await post('not json')).status).toBe(400);
    expect((await post('{"message":{}}')).status).toBe(400);
    expect((await post('{"update_id":"1"}')).status).toBe(400);
    expect((await post(`{"update_id":1,"x":"${'a'.repeat(MAX_BODY_BYTES)}"}`)).status).toBe(413);
    // Bytes, not characters: 100,000 three-byte characters are over 256 KB.
    expect((await post(`{"update_id":1,"x":"${'€'.repeat(100_000)}"}`)).status).toBe(413);
    expect(r.held()).toBe(0);
  });

  it('drain needs the Mac’s token, returns the oldest first, and deletes only what is acknowledged', async () => {
    const r = relayHere();
    for (const id of [12, 10, 11]) await r.deliver(note(id));
    expect((await r.drain(-1, 'wrong')).status).toBe(401);
    expect((await r.call('/drain', { method: 'POST', body: '{"ack_through":99}' })).status).toBe(
      401,
    );
    expect(r.held()).toBe(3);
    const first = (await (await r.drain(-1)).json()) as DrainResult;
    expect(first.updates.map((u) => u.update_id)).toEqual([10, 11, 12]);
    expect(first.held).toBe(3);
    expect(first.newest).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const after = (await (await r.drain(11)).json()) as DrainResult;
    expect(after.updates.map((u) => u.update_id)).toEqual([12]);
    expect(r.held()).toBe(1);
  });

  it('a drain returns at most one batch', async () => {
    const r = relayHere();
    for (let id = 1; id <= DRAIN_BATCH + 5; id++) await r.deliver(note(id));
    const d = (await (await r.drain(-1)).json()) as DrainResult;
    expect(d.updates).toHaveLength(DRAIN_BATCH);
    expect(d.held).toBe(DRAIN_BATCH + 5);
  });

  it('pushes only the id to an open socket: the push is a doorbell, the bytes come by drain', async () => {
    const r = relayHere();
    const ws = new FakeCfSocket();
    r.sockets.push(ws);
    await r.deliver(note(3, 'the venue fits 60'));
    expect(ws.sent).toEqual(['{"update_id":3}']);
  });

  it('nothing else answers, and the socket needs the token before it reaches the object', async () => {
    const r = relayHere();
    expect((await r.call('/telegram')).status).toBe(404);
    expect((await r.call('/')).status).toBe(404);
    expect((await r.call('/socket', { headers: { upgrade: 'websocket' } })).status).toBe(401);
  });
});

describe('M10 the cap: at most MAX_HELD, the oldest evicted and counted, never a failed delivery', () => {
  it('keeps the newest MAX_HELD, counts the evicted with when they arrived, and still answers 200', async () => {
    const r = relayHere();
    for (let id = 1; id <= MAX_HELD + 3; id++) expect((await r.deliver(note(id))).status).toBe(200);
    expect(r.held()).toBe(MAX_HELD);
    const d = (await (await r.drain(-1)).json()) as DrainResult;
    expect(d.updates[0]?.update_id).toBe(4);
    expect(d.held).toBe(MAX_HELD);
    expect(d.cap).toBe(MAX_HELD);
    expect(d.evicted).toMatchObject({ total: 3, untold: 3 });
    expect(d.evicted.untold_from).toMatch(/^\d{4}-/);
    expect(d.evicted.untold_to).toMatch(/^\d{4}-/);
  });

  it('the held count is kept, not counted: acks, retries and evictions keep it exact', async () => {
    const r = relayHere();
    for (const id of [1, 2, 2, 3]) await r.deliver(note(id));
    let d = (await (await r.drain(-1)).json()) as DrainResult;
    expect(d.held).toBe(3);
    d = (await (await r.drain(2)).json()) as DrainResult;
    expect(d.held).toBe(1);
    expect(d.held).toBe(r.held());
    expect(d.newest).toMatch(/^\d{4}-/);
  });

  it('told evictions leave the untold count, never below zero; the total stays', async () => {
    const r = relayHere();
    for (let id = 1; id <= MAX_HELD + 2; id++) await r.deliver(note(id));
    const told = async (k: number) =>
      (await (
        await r.call('/drain', {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ ack_through: -1, told_evicted: k }),
        })
      ).json()) as DrainResult;
    expect((await told(1)).evicted).toMatchObject({ total: 2, untold: 1 });
    const after = await told(5);
    expect(after.evicted).toEqual({ total: 2, untold: 0, untold_from: null, untold_to: null });
  });

  it('the Mac tells the lost notes in Telegram, then acknowledges them as told; a failed send is tried again', async () => {
    const r = relayHere();
    for (let id = 1; id <= MAX_HELD + 2; id++) await r.deliver(note(id));
    const told: Evicted[] = [];
    let fail = true;
    const rx = new RelayReceiver({
      client: new RelayClient(BASE, TOKEN, r.fetchFn),
      receive: () => Promise.resolve(),
      tellEvicted: (e) => {
        if (fail) {
          fail = false;
          return Promise.reject(new Error('no network'));
        }
        told.push(e);
        return Promise.resolve();
      },
      log: () => undefined,
    });
    await rx.wake();
    expect(told).toEqual([]);
    await rx.wake();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ total: 2, untold: 2 });
    expect(r.held()).toBe(0);
    const d = (await (await r.drain(-1)).json()) as DrainResult;
    expect(d.evicted).toMatchObject({ total: 2, untold: 0 });
    await rx.wake();
    expect(told).toHaveLength(1);
  });

  it('says it plainly', () => {
    const text = evictedNotice(
      {
        total: 5,
        untold: 2,
        untold_from: '2026-12-19T08:01:00.000Z',
        untold_to: '2026-12-19T08:30:00.000Z',
      },
      MAX_HELD,
    );
    expect(text).toBe(
      [
        'NOTES LOST: the relay was full (it keeps 2000) and dropped the 2 oldest update(s) it held, received between 2026-12-19 08:01 UTC and 2026-12-19 08:30 UTC.',
        'Anything you sent in that window may not have arrived: send those notes again.',
        'Dropped since the relay started: 5. npm run telegram -- relay status',
      ].join('\n'),
    );
  });
});

describe('M10 the Mac drains the relay', () => {
  const receiverOn = (r: ReturnType<typeof relayHere>, receive: (u: TgUpdate) => Promise<void>) =>
    new RelayReceiver({
      client: new RelayClient(BASE, TOKEN, r.fetchFn),
      receive,
      tellEvicted: () => Promise.resolve(),
      log: () => undefined,
    });

  it('handles every held update in order, across batches, and leaves the relay empty', async () => {
    const r = relayHere();
    for (let id = 100; id < 100 + DRAIN_BATCH + 3; id++) await r.deliver(note(id));
    const seen: number[] = [];
    const n = await receiverOn(r, (u) => {
      seen.push(u.update_id);
      return Promise.resolve();
    }).drainAll();
    expect(n).toBe(DRAIN_BATCH + 3);
    expect(seen).toEqual([...Array(DRAIN_BATCH + 3).keys()].map((i) => 100 + i));
    expect(r.held()).toBe(0);
  });

  it('what failed to be handled stays in the relay and is handled by the next drain', async () => {
    const r = relayHere();
    for (const id of [1, 2, 3]) await r.deliver(note(id));
    const seen: number[] = [];
    let fail = true;
    const rx = receiverOn(r, (u) => {
      if (u.update_id === 2 && fail) {
        fail = false;
        return Promise.reject(new Error('Mongo went away'));
      }
      seen.push(u.update_id);
      return Promise.resolve();
    });
    await rx.wake();
    expect(seen).toEqual([1]);
    expect(rx.lastDrain).toMatchObject({ error: 'Mongo went away' });
    await rx.wake();
    expect(seen).toEqual([1, 2, 3]);
    expect(r.held()).toBe(0);
  });

  it('a wrong token is said plainly', async () => {
    const r = relayHere();
    await expect(
      new RelayClient(BASE, 'nope'.padEnd(40, 'x'), r.fetchFn).drain(-1),
    ).rejects.toThrow('RELAY_DRAIN_TOKEN differs');
  });

  it('a body that is not JSON is acknowledged unhandled, and does not block the rest', async () => {
    const batches: DrainResult[] = [
      {
        updates: [
          { update_id: 1, received_at: 'x', body: '{oops' },
          { update_id: 2, received_at: 'x', body: JSON.stringify(note(2)) },
        ],
        held: 2,
        newest: 'x',
        evicted: NONE,
        cap: MAX_HELD,
      },
      EMPTY,
    ];
    const acks: number[] = [];
    const seen: number[] = [];
    const rx = new RelayReceiver({
      client: {
        drain: (ack) => {
          acks.push(ack);
          return Promise.resolve(batches.shift() ?? EMPTY);
        },
        socket: () => {
          throw new Error('no socket');
        },
      },
      receive: (u) => {
        seen.push(u.update_id);
        return Promise.resolve();
      },
      tellEvicted: () => Promise.resolve(),
      log: () => undefined,
    });
    await rx.drainAll();
    expect(seen).toEqual([2]);
    expect(acks).toEqual([-1, 2]);
  });

  it('a push during a drain makes one more drain, never two at once', async () => {
    let calls = 0;
    let running = 0;
    let most = 0;
    let release: () => void = () => undefined;
    const rx = new RelayReceiver({
      client: {
        drain: async () => {
          calls++;
          running++;
          most = Math.max(most, running);
          if (calls === 1) await new Promise<void>((res) => (release = res));
          running--;
          return EMPTY;
        },
        socket: () => {
          throw new Error('no socket');
        },
      },
      receive: () => Promise.resolve(),
      tellEvicted: () => Promise.resolve(),
      log: () => undefined,
    });
    const first = rx.wake();
    void rx.wake();
    void rx.wake();
    release();
    await first;
    expect(calls).toBe(2);
    expect(most).toBe(1);
  });
});

describe('M10 the socket: push wakes a drain; polling only while the socket is down', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  class FakeSocket implements SocketLike {
    sent: string[] = [];
    closed = false;
    /** Answer each ping, as Cloudflare's auto-response does. */
    autoPong = false;
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    send(d: string): void {
      this.sent.push(d);
      if (this.autoPong && d === 'ping') this.onmessage?.({ data: 'pong' });
    }
    close(): void {
      this.closed = true;
      this.onclose?.();
    }
  }

  const receiver = (autoPong: boolean) => {
    const sockets: FakeSocket[] = [];
    const t = { drains: 0 };
    const rx = new RelayReceiver({
      client: {
        drain: () => {
          t.drains++;
          return Promise.resolve(EMPTY);
        },
        socket: () => {
          const s = new FakeSocket();
          s.autoPong = autoPong;
          sockets.push(s);
          return s;
        },
      },
      receive: () => Promise.resolve(),
      tellEvicted: () => Promise.resolve(),
      log: () => undefined,
    });
    return { rx, sockets, t };
  };

  it('a healthy socket: drains at start, on open, on each push, and otherwise only every 15 minutes', async () => {
    vi.useFakeTimers();
    const { rx, sockets, t } = receiver(true);
    rx.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.drains).toBe(1);
    sockets[0]?.onopen?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.drains).toBe(2);
    sockets[0]?.onmessage?.({ data: '{"update_id":9}' });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.drains).toBe(3);
    // Pings answered: no polling for the next 14 minutes.
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(sockets[0]?.sent.filter((x) => x === 'ping').length).toBeGreaterThan(20);
    expect(rx.socketHealthy()).toBe(true);
    expect(t.drains).toBe(3);
    // 15 minutes without any drain: one safety drain.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.drains).toBe(4);
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(t.drains).toBe(4);
    await rx.stop();
  });

  it('a silent socket is closed after 75 s without a pong; while down, a drain every 60 s; reconnects', async () => {
    vi.useFakeTimers();
    const { rx, sockets, t } = receiver(false);
    rx.start();
    sockets[0]?.onopen?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.drains).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000); // pings unanswered, but within 75 s: still counted healthy
    expect(t.drains).toBe(2);
    await vi.advanceTimersByTimeAsync(30_000); // 90 s: no pong for 75 s, closed
    expect(sockets[0]?.closed).toBe(true);
    expect(rx.socketHealthy()).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000); // a new socket, not yet open
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(25_000); // 120 s: polling while down
    expect(t.drains).toBe(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.drains).toBe(4);
    await rx.stop();
    const before = t.drains;
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(t.drains).toBe(before);
  });
});

describe('M10 health: what only Telegram can say', () => {
  const now = new Date('2026-12-19T09:00:00Z');
  const sec = (d: Date) => Math.floor(d.getTime() / 1000);

  it('an error delivering to the relay in the last day is told at start, once', () => {
    const h = new RelayHealth(now);
    const info = {
      url: 'x',
      pending_update_count: 3,
      last_error_date: sec(now) - 3600,
      last_error_message: 'Wrong response from the webhook: 1027',
    };
    const told = h.check(info, now);
    expect(told).toContain('The relay is not receiving from Telegram at 2026-12-19 08:00 UTC');
    expect(told).toContain('3 update(s) waiting at Telegram');
    expect(told).toContain('npm run telegram -- relay off');
    expect(h.check(info, new Date(now.getTime() + 60_000))).toBeNull();
  });

  it('an old error is not told; updates waiting on two checks running are', () => {
    const h = new RelayHealth(now);
    const old = { url: 'x', pending_update_count: 0, last_error_date: sec(now) - 3 * 86_400 };
    expect(h.check(old, now)).toBeNull();
    expect(h.check({ ...old, pending_update_count: 1 }, now)).toBeNull();
    expect(h.check({ ...old, pending_update_count: 2 }, now)).toContain('2 update(s) waiting');
  });

  it('at most once a day', () => {
    const h = new RelayHealth(now);
    const err = (d: Date) => ({ url: 'x', pending_update_count: 0, last_error_date: sec(d) });
    expect(h.check(err(now), now)).not.toBeNull();
    const later = new Date(now.getTime() + 3_600_000);
    expect(h.check(err(later), later)).toBeNull();
    const tomorrow = new Date(now.getTime() + 86_400_000);
    expect(h.check(err(tomorrow), tomorrow)).not.toBeNull();
  });
});

describe('M10 the webhook calls', () => {
  it('setWebhook: the secret, one connection, the three update types, nothing dropped; deleteWebhook keeps what is pending', async () => {
    const bodies: Record<string, unknown>[] = [];
    const urls: string[] = [];
    const fetchFn = ((url: string, init: RequestInit) => {
      urls.push(url.replace(/bot[^/]+/, 'bot<token>'));
      bodies.push(JSON.parse(init.body as string) as Record<string, unknown>);
      return Promise.resolve(Response.json({ ok: true, result: true }));
    }) as unknown as typeof fetch;
    const api = new HttpTelegramApi('123:abc', fetchFn);
    await api.setWebhook({ url: `${BASE}/telegram`, secretToken: SECRET });
    await api.deleteWebhook();
    expect(urls).toEqual([
      'https://api.telegram.org/bot<token>/setWebhook',
      'https://api.telegram.org/bot<token>/deleteWebhook',
    ]);
    expect(bodies[0]).toEqual({
      url: `${BASE}/telegram`,
      secret_token: SECRET,
      max_connections: 1,
      allowed_updates: ['message', 'edited_message', 'callback_query'],
      drop_pending_updates: false,
    });
    expect(bodies[1]).toEqual({ drop_pending_updates: false });
  });
});
