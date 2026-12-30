import { describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/config/env.schema.js';
import { readAddressHeader } from '../../src/inbox/address-header.js';
import { setEnvLine } from '../../src/inbox/env-line.js';
import { GmailApiClient, toDecimalId, toHexId } from '../../src/inbox/gmail-api.client.js';
import { HttpGmail } from '../../src/inbox/gmail-api.http.js';
import { requireGmailApiCredentials } from '../../src/inbox/inbox.config.js';

const CREDS = {
  clientId: 'client-id-0001',
  clientSecret: 'client-secret-0001',
  refreshToken: 'refresh-token-0001',
};
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

describe('ids', () => {
  it('hex in the API, decimal over IMAP: there and back, with no precision lost', () => {
    expect(toDecimalId('ff')).toBe('255');
    expect(toDecimalId(toHexId('1278455344230334865'))).toBe('1278455344230334865');
  });
});

describe('address headers', () => {
  it.each([
    ['a@b.invalid', [{ address: 'a@b.invalid' }]],
    [
      '"Last, First" <a@b.invalid>, c@d.invalid',
      [{ name: 'Last, First', address: 'a@b.invalid' }, { address: 'c@d.invalid' }],
    ],
    ['"A \\"B\\" C" <a@b.invalid>', [{ name: 'A "B" C', address: 'a@b.invalid' }]],
    ['a@b.invalid (a comment, here)', [{ address: 'a@b.invalid' }]],
    [
      'Team: a@b.invalid, C <c@d.invalid>;',
      [{ address: 'a@b.invalid' }, { name: 'C', address: 'c@d.invalid' }],
    ],
    ['undisclosed-recipients:;', []],
    [undefined, []],
  ])('%s', (header, expected) => {
    expect(readAddressHeader(header)).toEqual(expected);
  });
});

describe('text parts', () => {
  async function bodyOf(bytes: Buffer, contentType: string, byReference = false): Promise<string> {
    const asked: string[] = [];
    const data = bytes.toString('base64url');
    const client = new GmailApiClient(
      {
        get: (path) => {
          asked.push(path);
          if (path === '/labels') return Promise.resolve({ labels: [{ id: 'L1', name: 'mug' }] });
          if (path.includes('/attachments/')) return Promise.resolve({ data });
          return Promise.resolve({
            id: 'ff',
            threadId: 'ff',
            labelIds: ['L1'],
            payload: {
              mimeType: 'text/plain',
              headers: [{ name: 'Content-Type', value: contentType }],
              body: byReference ? { attachmentId: 'big' } : { data },
            },
          });
        },
      },
      ['mug'],
    );
    await client.resolveLabelId('mug');
    return (await client.getFull({ id: '255', threadId: '255', folder: 'mug' })).bodyText;
  }

  it('UTF-8 is read as UTF-8 even when the header says otherwise; real Latin-1 by its charset', async () => {
    expect(await bodyOf(Buffer.from('Olá, até já'), 'text/plain; charset=iso-8859-1')).toBe(
      'Olá, até já',
    );
    expect(
      await bodyOf(Buffer.from('Olá, até já', 'latin1'), 'text/plain; charset=iso-8859-1'),
    ).toBe('Olá, até já');
  });

  it('format=flowed soft breaks are undone, as the IMAP library does', async () => {
    const wrapped = Buffer.from('one long \r\nline\r\nand another');
    expect((await bodyOf(wrapped, 'text/plain; format=flowed')).split(/\r?\n/)).toEqual([
      'one long line',
      'and another',
    ]);
  });

  it('a long text part given by reference is fetched', async () => {
    expect(await bodyOf(Buffer.from('long'), 'text/plain', true)).toBe('long');
  });
});

describe('HTTP: the token, and what an error may carry', () => {
  it('one token request for many reads; asked for again when it runs out', async () => {
    let now = 0;
    const urls: string[] = [];
    const http = new HttpGmail(
      CREDS,
      (url) => {
        const u = url instanceof URL ? url.href : (url as string);
        urls.push(u);
        return Promise.resolve(
          json(u.includes('/token') ? { access_token: 't', expires_in: 3600 } : { ok: true }),
        );
      },
      () => now,
    );
    await http.get('/labels');
    await http.get('/messages', { labelIds: 'L1', metadataHeaders: ['From', 'To'] });
    expect(urls.filter((u) => u.includes('/token'))).toHaveLength(1);
    expect(urls.at(-1)).toMatch(/\?labelIds=L1&metadataHeaders=From&metadataHeaders=To$/);
    now = 3_600_000;
    await http.get('/labels');
    expect(urls.filter((u) => u.includes('/token'))).toHaveLength(2);
  });

  it('a refused refresh token says what to run, and carries no secret', async () => {
    const http = new HttpGmail(CREDS, () => Promise.resolve(json({ error: 'invalid_grant' }, 400)));
    const client = new GmailApiClient(http, ['mug'], Object.values(CREDS));
    const err = await client.resolveLabelId('mug').catch((e: unknown) => e);
    expect(String(err)).toContain('npm run gmail-auth');
    for (const s of Object.values(CREDS))
      expect(JSON.stringify(err) + String(err)).not.toContain(s);
  });

  describe('waits and tries again', () => {
    /** Answers from `answers` in turn (the last one for good), and the waits it took. */
    function flaky(...answers: (() => Promise<Response>)[]) {
      const waits: number[] = [];
      let n = 0;
      const http = new HttpGmail(
        CREDS,
        (url) =>
          (url as URL | string).toString().includes('/token')
            ? Promise.resolve(json({ access_token: 't', expires_in: 3600 }))
            : (answers[Math.min(n++, answers.length - 1)] ?? ok)(),
        () => 0,
        (ms) => {
          waits.push(ms);
          return Promise.resolve();
        },
      );
      return { http, waits, tries: () => n };
    }
    const ok = () => Promise.resolve(json({ ok: true }));
    const refused = (status: number, reason: string) => () =>
      Promise.resolve(json({ error: { message: 'no', errors: [{ reason }] } }, status));
    const dropped = () => Promise.reject(new TypeError('fetch failed'));

    it.each([
      ['the per-minute quota', refused(403, 'rateLimitExceeded')],
      ['the per-user quota', refused(403, 'userRateLimitExceeded')],
      ['too many requests', refused(429, 'x')],
      ['a fault at Google', refused(503, 'backendError')],
      ['a dropped connection', dropped],
    ])('%s', async (_, bad) => {
      const t = flaky(bad, bad, ok);
      expect(await t.http.get('/labels')).toEqual({ ok: true });
      expect(t.waits.map((w) => Math.floor(w / 1000))).toEqual([
        expect.toSatisfy((s: number) => s === 2 || s === 3),
        expect.toSatisfy((s: number) => s === 4 || s === 5),
      ]);
    });

    it('outlasts the minute the quota is counted in, then gives up with the reason', async () => {
      const t = flaky(refused(403, 'rateLimitExceeded'));
      await expect(t.http.get('/labels')).rejects.toThrow('HTTP 403: no');
      expect(t.tries()).toBe(6);
      expect(t.waits.reduce((a, b) => a + b, 0)).toBeGreaterThan(60_000);
    });

    it.each([
      ['no permission', refused(403, 'insufficientPermissions')],
      ['the daily limit', refused(403, 'dailyLimitExceeded')],
      ['not found', refused(404, 'notFound')],
    ])('not for %s', async (_, bad) => {
      const t = flaky(bad, ok);
      await expect(t.http.get('/labels')).rejects.toThrow(/HTTP 40/);
      expect(t.waits).toEqual([]);
    });
  });

  it('an API error is scrubbed of the credentials it echoes', async () => {
    const http = new HttpGmail(CREDS, (url) =>
      Promise.resolve(
        (url as URL | string).toString().includes('/token')
          ? json({ access_token: 'ya29.token-value', expires_in: 3600 })
          : json({ error: { message: `bad Bearer ya29.token-value ${CREDS.refreshToken}` } }, 403),
      ),
    );
    const client = new GmailApiClient(http, ['mug'], Object.values(CREDS));
    const err = await client.resolveLabelId('mug').catch((e: unknown) => e);
    expect(String(err)).toContain('HTTP 403');
    expect(String(err)).not.toContain('ya29');
    expect(String(err)).not.toContain(CREDS.refreshToken);
  });
});

describe('configuration', () => {
  const base = { MONGODB_URI: 'mongodb://localhost', MONGODB_DB: 'x' };
  it('gmail_api unless told otherwise; imap is supported; anything else is refused', () => {
    expect(parseEnv(base).MAIL_TRANSPORT).toBe('gmail_api');
    expect(parseEnv({ ...base, MAIL_TRANSPORT: 'imap' }).MAIL_TRANSPORT).toBe('imap');
    expect(() => parseEnv({ ...base, MAIL_TRANSPORT: 'pop3' })).toThrow(/MAIL_TRANSPORT/);
  });
  it('a blank line in .env is the same as no line; a required one is still reported', () => {
    const c = parseEnv({ ...base, IMAP_APP_PASSWORD: '', IMAP_USER: ' ', MAIL_TRANSPORT: '' });
    expect(c.IMAP_APP_PASSWORD).toBeUndefined();
    expect(c.IMAP_USER).toBeUndefined();
    expect(c.MAIL_TRANSPORT).toBe('gmail_api');
    expect(() => parseEnv({ ...base, MONGODB_DB: '' })).toThrow(/MONGODB_DB/);
  });
  it('missing credentials are named, never shown', () => {
    const c = parseEnv({ ...base, GMAIL_API_CLIENT_ID: 'the-id' });
    expect(() => requireGmailApiCredentials(c)).toThrow(/CLIENT_SECRET[\s\S]*REFRESH_TOKEN/);
    expect(() => requireGmailApiCredentials(c)).not.toThrow(/the-id/);
  });
  it('the refresh token replaces its own line in .env, or is added; nothing else moves', () => {
    expect(setEnvLine('A=1\nT=old\nB=2\n', 'T', 'n$&w')).toBe('A=1\nT=n$&w\nB=2\n');
    expect(setEnvLine('A=1', 'T', 'new')).toBe('A=1\nT=new\n');
  });
});
