import { z } from 'zod';
import type { TgUpdate, WebhookInfo } from './telegram-api.js';

/**
 * M10: this Mac's side of the relay (relay/src/worker.ts). The relay holds Telegram's updates; this takes them, in
 * order, hands each to the bot, and acknowledges what was handled so the relay deletes it.
 *
 * The socket is the fast path: the relay pushes as soon as an update arrives, and the push WAKES a drain. Updates are
 * only ever handled from a drain, oldest first, and acknowledged as the prefix handled, so an ack can never delete an
 * update not yet handled (a push handled before an older update still in the relay would). While the socket is down
 * or not answering pings, a drain every 60 s stands in for it; while it is healthy, only a safety drain after 15
 * minutes without any drain (a few dozen requests a day, not 1,440). Handling an update twice (a crash between handling and the ack) is safe:
 * the intake makes one proposal per update id.
 */

export const HeldUpdateSchema = z.object({
  update_id: z.number().int(),
  received_at: z.string(),
  body: z.string(),
});
export type HeldUpdate = z.infer<typeof HeldUpdateSchema>;

/** What the relay's cap evicted (relay/src/worker.ts): all time, and those you have not yet been told about. */
const EvictedSchema = z.object({
  total: z.number().int(),
  untold: z.number().int(),
  untold_from: z.string().nullable(),
  untold_to: z.string().nullable(),
});
export type Evicted = z.infer<typeof EvictedSchema>;

const DrainSchema = z.object({
  updates: z.array(HeldUpdateSchema),
  held: z.number().int(),
  newest: z.string().nullable(),
  evicted: EvictedSchema,
  /** How many the relay keeps before it evicts the oldest. */
  cap: z.number().int(),
});
export type DrainResult = z.infer<typeof DrainSchema>;

export class RelayError extends Error {
  constructor(detail: string) {
    super(`relay: ${detail}`);
    this.name = 'RelayError';
  }
}

/** What the receiver needs of a socket: Node's WebSocket, or a fake. */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

export type OpenSocket = (url: string, token: string) => SocketLike;

/** Node's WebSocket (undici) takes headers: the token goes in Authorization, never in the URL. */
export const openNodeSocket: OpenSocket = (url, token) =>
  new WebSocket(url, {
    headers: { authorization: `Bearer ${token}` },
  }) as unknown as SocketLike;

export class RelayClient {
  constructor(
    readonly url: string,
    private readonly token: string,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly openSocket: OpenSocket = openNodeSocket,
  ) {}

  /** Acknowledges every update with an id <= `ackThrough` (-1: none) and returns the next held, oldest first. */
  /** `toldEvicted`: how many evictions you have just been told about, taken off the relay's untold count. */
  async drain(ackThrough: number, toldEvicted = 0): Promise<DrainResult> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.url}/drain`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ack_through: ackThrough, told_evicted: toldEvicted }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new RelayError(`drain failed (${err instanceof Error ? err.name : 'error'})`);
    }
    if (res.status === 401)
      throw new RelayError('drain refused (401): RELAY_DRAIN_TOKEN differs from the Worker’s');
    if (!res.ok) throw new RelayError(`drain: HTTP ${String(res.status)}`);
    const parsed = DrainSchema.safeParse(await res.json().catch(() => undefined));
    if (!parsed.success) throw new RelayError('drain: not a relay answer');
    return parsed.data;
  }

  socket(): SocketLike {
    return this.openSocket(`${this.url.replace(/^http/, 'ws')}/socket`, this.token);
  }
}

export interface ReceiverDeps {
  client: Pick<RelayClient, 'drain' | 'socket'>;
  /** The bot: handles one update and moves its cursor (TelegramBot.receive). */
  receive: (u: TgUpdate) => Promise<void>;
  /**
   * The relay was full and evicted updates you have not been told about: tell the owner. Only once this resolves are
   * they acknowledged as told (with the next drain), so a failed send is tried again by the next drain.
   */
  tellEvicted: (e: Evicted, cap: number) => Promise<void>;
  log: (line: string) => void;
}

/** The one thing that must be told: notes lost because the relay was full. */
export function evictedNotice(e: Evicted, cap: number): string {
  const span = (iso: string | null): string =>
    iso ? `${iso.slice(0, 16).replace('T', ' ')} UTC` : '?';
  return [
    `NOTES LOST: the relay was full (it keeps ${String(cap)}) and dropped the ${String(e.untold)} oldest update(s) it held, received between ${span(e.untold_from)} and ${span(e.untold_to)}.`,
    'Anything you sent in that window may not have arrived: send those notes again.',
    `Dropped since the relay started: ${String(e.total)}. npm run telegram -- relay status`,
  ].join('\n');
}

/** How often the fallback looks: it drains only while the socket is down or silent. */
export const FALLBACK_DRAIN_MS = 60_000;
/** With a healthy socket: a drain at least this often anyway, should a doorbell ever be lost. */
export const SAFETY_DRAIN_MS = 15 * 60_000;
const PING_MS = 30_000;
const PONG_DEADLINE_MS = 75_000;
const RECONNECT_MIN_MS = 5_000;
const RECONNECT_MAX_MS = 60_000;

export class RelayReceiver {
  /** The last update handled and not yet acknowledged to the relay. */
  private pendingAck = -1;
  /** Evictions told to the owner and not yet acknowledged to the relay. */
  private toldEvicted = 0;
  private draining: Promise<void> | null = null;
  private again = false;
  private socket: SocketLike | null = null;
  private stopped = true;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private lastPong = 0;
  private socketOpen = false;
  /** When the last drain ended, whatever woke it. */
  private lastDrainAt = 0;
  private reconnectMs = RECONNECT_MIN_MS;
  /** How the last drain went: for `relay status` and the health check. */
  lastDrain:
    { at: Date; held: number; newest: string | null } | { at: Date; error: string } | null = null;

  constructor(private readonly d: ReceiverDeps) {}

  /**
   * Drains until the relay holds nothing, handling each update in order. Returns how many were handled. An update
   * whose body is not JSON is logged and acknowledged: it can never be handled, and it must not block the rest.
   */
  async drainAll(): Promise<number> {
    let handled = 0;
    for (;;) {
      const r = await this.d.client.drain(this.pendingAck, this.toldEvicted);
      this.pendingAck = -1;
      this.toldEvicted = 0;
      this.lastDrain = { at: new Date(), held: r.held, newest: r.newest };
      this.lastDrainAt = Date.now();
      if (r.evicted.untold > 0) {
        this.d.log(`relay: ${String(r.evicted.untold)} update(s) evicted while full; telling`);
        await this.d.tellEvicted(r.evicted, r.cap);
        this.toldEvicted = r.evicted.untold;
      }
      // Done when nothing is held and nothing told waits to be acknowledged (a drain that exits keeps no promise).
      if (r.updates.length === 0 && this.toldEvicted === 0) return handled;
      for (const h of r.updates) {
        let u: TgUpdate | undefined;
        try {
          u = JSON.parse(h.body) as TgUpdate;
        } catch {
          this.d.log(`relay: update ${String(h.update_id)} is not JSON; acknowledged unhandled`);
        }
        if (u) await this.d.receive(u);
        this.pendingAck = h.update_id;
        handled++;
      }
    }
  }

  /** Whether a push came while the last drain ran (read through a method: it changes while the drain awaits). */
  private wanted(): boolean {
    return this.again;
  }

  /** A drain now, or once more after the one running: never two at once. */
  wake(): Promise<void> {
    if (this.draining) {
      this.again = true;
      return this.draining;
    }
    this.draining = (async () => {
      try {
        do {
          this.again = false;
          const n = await this.drainAll();
          if (n > 0) this.d.log(`relay: handled ${String(n)} update(s)`);
        } while (this.wanted());
      } catch (err) {
        const what = err instanceof Error ? err.message : 'error';
        this.lastDrain = { at: new Date(), error: what };
        this.lastDrainAt = Date.now();
        this.d.log(`relay: ${what}`);
      } finally {
        this.draining = null;
      }
    })();
    return this.draining;
  }

  /** Open, and answering pings: its doorbells arrive, so no polling is needed. */
  socketHealthy(): boolean {
    return this.socketOpen && Date.now() - this.lastPong <= PONG_DEADLINE_MS;
  }

  /**
   * The socket (a push wakes a drain), a first drain at once, and the fallback: every 60 s it drains if the socket is
   * not healthy, or if no drain at all has run for 15 minutes.
   */
  start(): void {
    this.stopped = false;
    this.connect();
    this.timers.push(
      setInterval(() => {
        if (!this.socketHealthy() || Date.now() - this.lastDrainAt >= SAFETY_DRAIN_MS)
          void this.wake();
      }, FALLBACK_DRAIN_MS),
    );
    void this.wake();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.socket?.close();
    this.socket = null;
    this.socketOpen = false;
    await this.draining;
  }

  private connect(): void {
    if (this.stopped) return;
    let s: SocketLike;
    try {
      s = this.d.client.socket();
    } catch (err) {
      this.d.log(`relay: socket failed (${err instanceof Error ? err.name : 'error'})`);
      this.reconnectLater();
      return;
    }
    this.socket = s;
    let ping: ReturnType<typeof setInterval> | undefined;
    s.onopen = () => {
      this.reconnectMs = RECONNECT_MIN_MS;
      this.lastPong = Date.now();
      this.socketOpen = true;
      this.d.log('relay: socket open');
      // Whatever arrived while the socket was down.
      void this.wake();
      ping = setInterval(() => {
        if (Date.now() - this.lastPong > PONG_DEADLINE_MS) {
          this.d.log('relay: no pong; reconnecting');
          s.close();
          return;
        }
        try {
          s.send('ping');
        } catch {
          s.close();
        }
      }, PING_MS);
    };
    s.onmessage = (e) => {
      if (e.data === 'pong') {
        this.lastPong = Date.now();
        return;
      }
      void this.wake();
    };
    s.onerror = () => {
      // onclose follows.
    };
    s.onclose = () => {
      if (ping) clearInterval(ping);
      if (this.socket === s) {
        this.socket = null;
        this.socketOpen = false;
      }
      if (!this.stopped) {
        this.d.log('relay: socket closed');
        this.reconnectLater();
      }
    };
  }

  private reconnectLater(): void {
    const t = setTimeout(() => {
      this.timers = this.timers.filter((x) => x !== t);
      this.connect();
    }, this.reconnectMs);
    this.timers.push(t);
    this.reconnectMs = Math.min(this.reconnectMs * 2, RECONNECT_MAX_MS);
  }
}

// ---- health: what only Telegram can say -------------------------------------------------------------------

/**
 * Telegram failing to deliver to the relay is the one failure the relay cannot report: Telegram holds those updates
 * for 24 hours and then drops them. Checked from getWebhookInfo; told once a day at most.
 *  - an error delivering to the relay newer than the last one told;
 *  - updates waiting at Telegram on two checks running (one waiting a moment is a delivery in flight).
 */
export class RelayHealth {
  private lastErrorTold: number;
  private pendingBefore = false;
  private toldOn: string | null = null;

  constructor(now: Date) {
    // An error from the last day is worth telling at start: it may have happened while the Mac was off.
    this.lastErrorTold = Math.floor(now.getTime() / 1000) - 24 * 3600;
  }

  check(info: WebhookInfo, now: Date): string | null {
    const err =
      info.last_error_date !== undefined && info.last_error_date > this.lastErrorTold
        ? info.last_error_date
        : undefined;
    const stuck = info.pending_update_count > 0 && this.pendingBefore;
    this.pendingBefore = info.pending_update_count > 0;
    if (err === undefined && !stuck) return null;
    const day = now.toISOString().slice(0, 10);
    if (this.toldOn === day) return null;
    this.toldOn = day;
    if (err !== undefined) this.lastErrorTold = err;
    const when =
      err !== undefined
        ? ` at ${new Date(err * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`
        : '';
    return [
      `The relay is not receiving from Telegram${when}${info.last_error_message ? `: ${info.last_error_message}` : ''}.`,
      `${String(info.pending_update_count)} update(s) waiting at Telegram, which keeps them for 24 hours and then drops them.`,
      'Check: npm run telegram -- relay status. Back to long polling: npm run telegram -- relay off.',
    ].join('\n');
  }
}
