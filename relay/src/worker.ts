/**
 * M10: the Telegram relay. A Cloudflare Worker and ONE SQLite-backed Durable Object that hold Telegram's updates until
 * the Mac takes them. It stays dumb: it checks a secret, stores the raw bytes, forwards them, deletes what the Mac
 * acknowledges. No parsing beyond the update's id (the key), no model, no Telegram call, no bot token, no logging of
 * a body. Every decision is the app's (src/telegram/relay.ts).
 *
 *   POST /telegram   Telegram's webhook. The X-Telegram-Bot-Api-Secret-Token header must match, else 401. The raw
 *                    body is stored; 200 only once it is, so a failed insert makes Telegram retry. Then it is pushed
 *                    to the Mac's socket, if one is open.
 *   POST /drain      The Mac (Bearer token). Body {"ack_through": n, "told_evicted": k}: deletes every update with an
 *                    id <= n (-1: none), takes k off the evictions not yet told, and returns the next 50 held, oldest
 *                    first, with how many are held and what the cap evicted.
 *
 * The table is bounded: at most MAX_HELD updates. Past that the oldest are deleted and COUNTED (in total, and those
 * the Mac has not yet told you about, with when they had arrived), so a full relay never fails a delivery in silence.
 *   GET  /socket     The Mac (Bearer token): a WebSocket. Each stored update's id is pushed on it as it arrives,
 *                    and the Mac drains at once: the push is the doorbell, /drain the one door. "ping" is answered
 *                    "pong" without waking the object.
 *
 * The socket uses the hibernation API: an idle open socket costs no duration. Cloudflare's types are declared here,
 * narrowly, so this file typechecks with the app's (test/unit/relay-worker.test.ts runs it under Node).
 */

export interface Env {
  RELAY: DurableObjectNamespaceLike;
  TELEGRAM_WEBHOOK_SECRET: string;
  RELAY_DRAIN_TOKEN: string;
}

/** The part of Cloudflare's WebSocket the relay uses. */
export interface RelaySocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

interface SqlCursor {
  toArray(): Record<string, unknown>[];
}
export interface DurableObjectStateLike {
  storage: { sql: { exec(query: string, ...bindings: unknown[]): SqlCursor } };
  acceptWebSocket(ws: RelaySocket): void;
  getWebSockets(): RelaySocket[];
  setWebSocketAutoResponse(pair: unknown): void;
}
export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(req: Request): Promise<Response> };
}

declare const WebSocketPair: new () => { 0: RelaySocket; 1: RelaySocket };
declare const WebSocketRequestResponsePair: new (request: string, response: string) => unknown;

/**
 * The bound (specs/M10-telegram-relay.md, "The cap"). Telegram's updates are about a kilobyte; the largest real one (a
 * 4,096-character message replying to another, with entities, JSON-escaped) is some tens of kilobytes. So no update is
 * refused for size below 256 KB, and at most MAX_HELD are kept: 2,000 x 256 KB = 512 MB at the very worst, half of the
 * smallest per-object limit Cloudflare documents for the Free plan (1 GB), a tenth of the account's 5 GB. Past
 * MAX_HELD the OLDEST are evicted, counted, and the Mac is told: storage never fills, so a delivery never fails for it.
 */
export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_HELD = 2_000;
export const DRAIN_BATCH = 50;

const text = (status: number, body = ''): Response => new Response(body, { status });

/** Equal without leaking where they differ: both sides hashed, then compared in full. */
async function sameSecret(given: string | null, expected: string | undefined): Promise<boolean> {
  if (!given || !expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(given)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

const bearer = (req: Request): string | null => {
  const h = req.headers.get('authorization') ?? '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
};

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(req.url);
    const relay = (): Promise<Response> => env.RELAY.get(env.RELAY.idFromName('relay')).fetch(req);
    if (pathname === '/telegram' && req.method === 'POST') {
      const secret = req.headers.get('x-telegram-bot-api-secret-token');
      if (!(await sameSecret(secret, env.TELEGRAM_WEBHOOK_SECRET))) return text(401);
      return relay();
    }
    if (
      (pathname === '/drain' && req.method === 'POST') ||
      (pathname === '/socket' && req.method === 'GET')
    ) {
      if (!(await sameSecret(bearer(req), env.RELAY_DRAIN_TOKEN))) return text(401);
      return relay();
    }
    return text(404);
  },
};

/** What the cap has evicted: all time, and since the Mac last told you (with when those had arrived). */
export interface Evicted {
  total: number;
  untold: number;
  untold_from: string | null;
  untold_to: string | null;
}

export interface HeldRow {
  update_id: number;
  received_at: string;
  /** The raw JSON Telegram sent, byte for byte. */
  body: string;
}

export class Relay {
  private readonly sql: DurableObjectStateLike['storage']['sql'];

  constructor(
    private readonly ctx: DurableObjectStateLike,
    _env: unknown,
  ) {
    this.sql = ctx.storage.sql;
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS updates (update_id INTEGER PRIMARY KEY, received_at TEXT NOT NULL, body TEXT NOT NULL)',
    );
    // One row of counters: how many are held (kept here so no request counts the table), and what the cap evicted.
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS counters (id INTEGER PRIMARY KEY CHECK (id = 1), held INTEGER NOT NULL, evicted_total INTEGER NOT NULL, evicted_untold INTEGER NOT NULL, untold_from TEXT, untold_to TEXT)',
    );
    this.sql.exec(
      'INSERT OR IGNORE INTO counters (id, held, evicted_total, evicted_untold) VALUES (1, (SELECT COUNT(*) FROM updates), 0, 0)',
    );
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (pathname === '/telegram') return await this.store(req);
    if (pathname === '/drain') return await this.drain(req);
    if (pathname === '/socket') return this.socket(req);
    return text(404);
  }

  private async store(req: Request): Promise<Response> {
    const body = await req.text();
    if (new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES) return text(413);
    // The one field read: the key. Everything else is stored as it came.
    let id: unknown;
    try {
      id = (JSON.parse(body) as { update_id?: unknown }).update_id;
    } catch {
      return text(400);
    }
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) return text(400);
    const row: HeldRow = { update_id: id, received_at: new Date().toISOString(), body };
    // A retried delivery of the same update is stored once (and counted once).
    const inserted = this.sql
      .exec(
        'INSERT OR IGNORE INTO updates (update_id, received_at, body) VALUES (?, ?, ?) RETURNING update_id',
        row.update_id,
        row.received_at,
        row.body,
      )
      .toArray().length;
    if (inserted > 0) {
      this.sql.exec('UPDATE counters SET held = held + ? WHERE id = 1', inserted);
      this.evictOverCap();
    }
    const message = JSON.stringify({ update_id: row.update_id });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(message);
      } catch {
        // A socket that is going away: the update is held, and the Mac drains it.
      }
    }
    return text(200);
  }

  private counters(): { held: number } & Evicted {
    const [c] = this.sql
      .exec(
        'SELECT held, evicted_total, evicted_untold, untold_from, untold_to FROM counters WHERE id = 1',
      )
      .toArray();
    return {
      held: Number(c?.held ?? 0),
      total: Number(c?.evicted_total ?? 0),
      untold: Number(c?.evicted_untold ?? 0),
      untold_from: (c?.untold_from as string | null | undefined) ?? null,
      untold_to: (c?.untold_to as string | null | undefined) ?? null,
    };
  }

  /** Past the cap: the oldest go, and are counted. Normally one at a time, as each new update arrives. */
  private evictOverCap(): void {
    const over = this.counters().held - MAX_HELD;
    if (over <= 0) return;
    const gone = this.sql
      .exec(
        'DELETE FROM updates WHERE update_id IN (SELECT update_id FROM updates ORDER BY update_id LIMIT ?) RETURNING received_at',
        over,
      )
      .toArray()
      .map((r) => String(r.received_at))
      .sort();
    if (gone.length === 0) return;
    this.sql.exec(
      'UPDATE counters SET held = held - ?, evicted_total = evicted_total + ?, evicted_untold = evicted_untold + ?, untold_from = COALESCE(untold_from, ?), untold_to = ? WHERE id = 1',
      gone.length,
      gone.length,
      gone.length,
      gone[0],
      gone.at(-1),
    );
  }

  private ack(through: unknown): void {
    if (typeof through !== 'number' || !Number.isSafeInteger(through) || through < 0) return;
    const deleted = this.sql
      .exec('DELETE FROM updates WHERE update_id <= ? RETURNING update_id', through)
      .toArray().length;
    if (deleted > 0) this.sql.exec('UPDATE counters SET held = held - ? WHERE id = 1', deleted);
  }

  /** The Mac told you about `told` evictions: they leave the untold count (never below zero). */
  private told(told: unknown): void {
    if (typeof told !== 'number' || !Number.isSafeInteger(told) || told <= 0) return;
    this.sql.exec(
      'UPDATE counters SET evicted_untold = MAX(0, evicted_untold - ?) WHERE id = 1',
      told,
    );
    this.sql.exec(
      'UPDATE counters SET untold_from = NULL, untold_to = NULL WHERE id = 1 AND evicted_untold = 0',
    );
  }

  private async drain(req: Request): Promise<Response> {
    let body: { ack_through?: unknown; told_evicted?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return text(400);
    }
    this.ack(body.ack_through);
    this.told(body.told_evicted);
    const updates = this.sql
      .exec(
        'SELECT update_id, received_at, body FROM updates ORDER BY update_id LIMIT ?',
        DRAIN_BATCH,
      )
      .toArray() as unknown as HeldRow[];
    const [newest] = this.sql
      .exec('SELECT received_at FROM updates ORDER BY update_id DESC LIMIT 1')
      .toArray();
    const { held, ...evicted } = this.counters();
    return Response.json({
      updates,
      held,
      newest: (newest?.received_at as string | undefined) ?? null,
      evicted,
      cap: MAX_HELD,
    });
  }

  private socket(req: Request): Response {
    if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return text(426);
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
  }

  /** The Mac sends nothing but "ping", which the auto-response answers: anything else is ignored. */
  webSocketMessage(): void {
    // Nothing: acknowledgements go through /drain only.
  }

  webSocketClose(ws: RelaySocket): void {
    try {
      ws.close(1000, 'closing');
    } catch {
      // Already closed.
    }
  }
}
