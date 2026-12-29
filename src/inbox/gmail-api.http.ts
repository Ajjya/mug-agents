import type { GmailApiCredentials } from './inbox.config.js';

/**
 * M11: HTTPS to the Gmail API. The only request it can make to Gmail is a GET, so nothing built on it can change the
 * mailbox. The one POST is Google's token endpoint. No error carries a URL, a header or a token: a status, and the
 * text Google gives as its reason.
 */
export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const TIMEOUT_MS = 30_000;
/**
 * Waits between tries, 62 s together: the quota is counted per minute (6,000 units per user; one new message costs 120),
 * so a poll that ran into it goes on when the minute is over. Then it gives up: what it stored is kept.
 */
const RETRY_WAITS_MS = [2_000, 4_000, 8_000, 16_000, 32_000] as const;
const RATE_LIMITED = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);

export type Query = Record<string, string | readonly string[]>;

export interface GmailHttp {
  get(path: string, query?: Query): Promise<unknown>;
}

export class GmailApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** Google's own word for it, when it gave one: `rateLimitExceeded`, `userRateLimitExceeded`, ... */
    public readonly reason?: string,
  ) {
    super(message);
    this.name = 'GmailApiError';
  }
}

/** The quota, a fault at Google's end, or a connection that failed. Every request here only reads, so again is safe. */
const worthRetrying = (err: unknown): boolean =>
  err instanceof GmailApiError
    ? err.status === 429 ||
      err.status >= 500 ||
      (err.status === 403 && RATE_LIMITED.has(err.reason ?? ''))
    : err instanceof TypeError || (err instanceof DOMException && err.name === 'TimeoutError');

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;

export class HttpGmail implements GmailHttp {
  private token: { value: string; until: number } | undefined;

  constructor(
    private readonly creds: GmailApiCredentials,
    private readonly send: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  async get(path: string, query: Query = {}): Promise<unknown> {
    for (const wait of RETRY_WAITS_MS) {
      try {
        return await this.once(path, query);
      } catch (err) {
        if (!worthRetrying(err)) throw err;
      }
      await this.sleep(wait + Math.random() * 1000);
    }
    return await this.once(path, query);
  }

  private async once(path: string, query: Query): Promise<unknown> {
    const url = new URL(API + path);
    url.search = new URLSearchParams(
      Object.entries(query).flatMap(([k, v]) =>
        (typeof v === 'string' ? [v] : v).map((one): [string, string] => [k, one]),
      ),
    ).toString();
    const res = await this.send(url, {
      headers: { authorization: `Bearer ${await this.accessToken()}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body: unknown = await res.json().catch(() => undefined);
    if (res.ok) return body;
    const error = field(body, 'error');
    const why = field(error, 'message');
    const errors = field(error, 'errors');
    const reason: unknown = Array.isArray(errors) ? field(errors[0], 'reason') : undefined;
    throw new GmailApiError(
      res.status,
      `HTTP ${String(res.status)}${typeof why === 'string' ? `: ${why}` : ''}`,
      typeof reason === 'string' ? reason : undefined,
    );
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.until > this.now()) return this.token.value;
    const res = await this.send(TOKEN_ENDPOINT, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: this.creds.clientId,
        client_secret: this.creds.clientSecret,
        refresh_token: this.creds.refreshToken,
        grant_type: 'refresh_token',
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body: unknown = await res.json().catch(() => undefined);
    const value = field(body, 'access_token');
    if (!res.ok || typeof value !== 'string') {
      const why = field(body, 'error');
      throw new GmailApiError(
        res.status,
        why === 'invalid_grant'
          ? 'Google refused the refresh token (expired or revoked; a Google app in "Testing" expires it after 7 days). Run: npm run gmail-auth'
          : `no access token: HTTP ${String(res.status)}${typeof why === 'string' ? ` ${why}` : ''}`,
      );
    }
    const seconds = Number(field(body, 'expires_in'));
    this.token = {
      value,
      until: this.now() + (Number.isFinite(seconds) ? seconds - 60 : 0) * 1000,
    };
    return value;
  }
}
