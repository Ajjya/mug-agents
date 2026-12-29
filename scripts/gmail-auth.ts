import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { loadConfig } from '../src/config/config.module.js';
import { GMAIL_SCOPE, TOKEN_ENDPOINT } from '../src/inbox/gmail-api.http.js';
import { setEnvLine } from '../src/inbox/env-line.js';

/**
 * M11: `npm run gmail-auth`. You sign in to Google in your own browser; this gets the refresh token the Gmail API
 * transport needs and writes it to .env as GMAIL_API_REFRESH_TOKEN. The token is never printed. Google's flow for an
 * installed app: a loopback address, PKCE and a state check. The one scope asked for is read-only.
 */
async function main(): Promise<number> {
  const { GMAIL_API_CLIENT_ID: clientId, GMAIL_API_CLIENT_SECRET: clientSecret } = loadConfig();
  if (!clientId || !clientSecret) {
    console.error(
      'Set GMAIL_API_CLIENT_ID and GMAIL_API_CLIENT_SECRET in .env first (README, "Two mail transports").',
    );
    return 1;
  }
  if (!existsSync('.env')) {
    console.error('No .env here: run this from the repository.');
    return 1;
  }
  const verifier = randomBytes(48).toString('base64url');
  const state = randomBytes(24).toString('base64url');
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const redirect = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirect,
    response_type: 'code',
    scope: GMAIL_SCOPE,
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    access_type: 'offline',
    prompt: 'consent',
  }).toString();
  console.log(`Open this in your browser and sign in with the mailbox's account:\n\n${url.href}\n`);
  try {
    const code = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('nobody signed in within 10 minutes'));
      }, 600_000);
      server.on('request', (req, res) => {
        const q = new URL(req.url ?? '/', redirect).searchParams;
        const got = Buffer.from(q.get('state') ?? '');
        const want = Buffer.from(state);
        if (got.length !== want.length || !timingSafeEqual(got, want)) {
          res.writeHead(400).end('Not the sign-in this command started.');
          return;
        }
        clearTimeout(timer);
        const granted = q.get('code');
        res.end(granted ? 'Done. You can close this tab.' : 'Not granted. You can close this tab.');
        if (granted) resolve(granted);
        else reject(new Error(`Google did not grant access (${q.get('error') ?? 'no reason'})`));
      });
    });
    const res = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        redirect_uri: redirect,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const answer = z
      .object({ refresh_token: z.string().min(1), scope: z.string() })
      .safeParse(await res.json().catch(() => undefined));
    if (!res.ok || !answer.success) {
      console.error(`Google gave no refresh token (HTTP ${String(res.status)}). Nothing written.`);
      return 1;
    }
    if (answer.data.scope !== GMAIL_SCOPE) {
      console.error('Google granted something other than read-only Gmail access. Nothing written.');
      return 1;
    }
    writeFileSync(
      '.env',
      setEnvLine(
        readFileSync('.env', 'utf8'),
        'GMAIL_API_REFRESH_TOKEN',
        answer.data.refresh_token,
      ),
    );
    console.log('Wrote GMAIL_API_REFRESH_TOKEN to .env. Next: npm run inbox -- compare-transports');
    return 0;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : 'failed');
    process.exitCode = 1;
  },
);
