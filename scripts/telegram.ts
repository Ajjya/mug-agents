import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { Db } from 'mongodb';
import type { AppConfig } from '../src/config/env.schema.js';
import { LAUNCHD_BOT_LABEL } from '../src/intake/daily.js';
import { IntakeModule } from '../src/intake/intake.module.js';
import { ProposalService } from '../src/intake/proposal.service.js';
import { Closing } from '../src/events/closing.js';
import { Publications } from '../src/events/publications.js';
import { MONGO_DB } from '../src/mongo/tokens.js';
import {
  MongoTelegramCursorRepository,
  MongoTelegramMessagesRepository,
} from '../src/repositories/telegram.repository.js';
import { TelegramBot } from '../src/telegram/bot.js';
import { evictedNotice, RelayClient, RelayHealth, RelayReceiver } from '../src/telegram/relay.js';
import {
  HttpTelegramApi,
  TelegramApiError,
  type TelegramApi,
} from '../src/telegram/telegram-api.js';
import { runCli } from './cli.js';
import { bootout, domain, jobState, launchctl, plistPath } from './launchd.js';

const USAGE = `Usage: npm run telegram [-- whoami | dry "<note>" | relay on|off|status|drain]

The Telegram intake (M6), as a transport over the intake service (M7). Runs on this machine. It takes Telegram's
updates in one of two ways, whichever Telegram says is set (getWebhookInfo), checked at start and every minute:
  - long polling: Telegram keeps messages for 24 hours, so notes written while the Mac is off longer are lost;
  - the relay (M10, relay/): a Cloudflare Worker receives the webhook and holds every update until this Mac takes it.
    It pushes each one as it arrives, so buttons stay instant; the bot polls it every 60 s only while the socket is
    down (and every 15 minutes regardless, as a safety net).
Notes and receipts are the same proposals the page shows (http://127.0.0.1:3000): what you confirm on one is gone from
the other.

  (no command)   run the bot until Ctrl-C. Needs TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_CHAT_ID in .env
  dry "<note>"   what the bot WOULD propose for this note, from the real model and the real record: the model's
                 spans, the event matched and why, each field beside its words. Stores, sends and writes nothing
  whoami         waits for ONE message to the bot and prints its chat id, for TELEGRAM_OWNER_CHAT_ID. Replies to
                 nothing; the message is consumed (it is not read as a note later). Long polling only

  relay on       checks the relay answers with RELAY_DRAIN_TOKEN, then points Telegram's webhook at it. Long polling
                 stops: Telegram allows one or the other. A running bot switches by itself
  relay off      back to long polling, in one command: deleteWebhook (what Telegram holds is kept), the launchd bot
                 stopped, everything the relay holds drained and handled, the bot started again
  relay status   which way updates come, what Telegram reports about delivering to the relay, what the relay holds
                 (counts only)
  relay drain    handles what the relay still holds (after a relay off that could not reach it)

Calls a model to read each note and receipt. Nothing is written to the record until you confirm fields with the
buttons and press Write.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { help: { type: 'boolean', short: 'h' } },
});

const POLL_SECONDS = 50;
/** How often the page's changes are looked for, between long polls. */
const SYNC_MS = 3_000;
/** Through the relay: how often Telegram is asked whether the webhook is still set and delivering. */
const WEBHOOK_CHECK_MS = 60_000;
/** Long polling with the relay configured: how often to retry draining what a failed `relay off` left there. */
const LEFTOVER_RETRY_MS = 15 * 60_000;

const stamp = (): string => new Date().toISOString();

interface RelayConfig {
  url: string;
  secret: string;
  token: string;
}

/** All three or none: half a relay configuration is a mistake to say, not to guess around. */
function relayConfig(config: AppConfig): RelayConfig | undefined | string {
  const {
    TELEGRAM_RELAY_URL: url,
    TELEGRAM_WEBHOOK_SECRET: secret,
    RELAY_DRAIN_TOKEN: token,
  } = config;
  if (!url && !secret && !token) return undefined;
  if (!url || !secret || !token)
    return 'The relay needs TELEGRAM_RELAY_URL, TELEGRAM_WEBHOOK_SECRET and RELAY_DRAIN_TOKEN in .env: one is missing.';
  return { url, secret, token };
}

// ---- launchd: the bot job, stopped while `relay off` drains, so two processes do not drain at once ----------

const botPlist = plistPath(LAUNCHD_BOT_LABEL);

const sleep = async (ms: number, run: { stopping: boolean }): Promise<void> => {
  const end = Date.now() + ms;
  while (!run.stopping && Date.now() < end)
    await new Promise((r) => setTimeout(r, Math.min(1_000, end - Date.now())));
};

runCli(
  async (app, config) => {
    if (values.help) {
      console.log(USAGE);
      return 0;
    }
    const db = app.get<Db>(MONGO_DB, { strict: false });
    const intake = app.get(ProposalService, { strict: false });
    const cursor = new MongoTelegramCursorRepository(db);
    const log = (line: string): void => {
      console.log(`${stamp()} ${line}`);
    };
    const makeBot = (api: TelegramApi, owner: number): TelegramBot =>
      new TelegramBot({
        api,
        cursor,
        messages: new MongoTelegramMessagesRepository(db),
        intake,
        publications: app.get(Publications, { strict: false }),
        closing: app.get(Closing, { strict: false }),
        ownerChatId: owner,
        now: () => new Date(),
        log,
      });

    if (positionals[0] === 'dry') {
      const text = positionals.slice(1).join(' ').trim();
      if (!text) {
        console.error(USAGE);
        return 2;
      }
      // The service's preview: neither sends, nor stores, nor writes.
      console.log(await intake.preview(text, new Date()));
      return 0;
    }

    const token = config.TELEGRAM_BOT_TOKEN;
    if (!token) {
      console.error('TELEGRAM_BOT_TOKEN is not set in .env: the bot cannot start.');
      return 1;
    }
    const api = new HttpTelegramApi(token);
    const relay = relayConfig(config);
    if (typeof relay === 'string') {
      console.error(relay);
      return 1;
    }
    const client = relay ? new RelayClient(relay.url, relay.token) : undefined;
    const webhookUrl = relay ? `${relay.url}/telegram` : undefined;

    if (positionals[0] === 'whoami') {
      console.log('Send any message to the bot now (waiting up to 2 minutes)...');
      const offset = (await cursor.get())?.offset ?? 0;
      for (let i = 0; i < 3; i++) {
        const updates = await api.getUpdates(offset, 40);
        const m = updates.map((u) => u.message).find((x) => x?.chat.type === 'private');
        const last = updates.at(-1);
        if (last) await cursor.advance(last.update_id + 1, new Date());
        if (m) {
          console.log(
            `Chat id: ${String(m.chat.id)}\nPut TELEGRAM_OWNER_CHAT_ID=${String(m.chat.id)} in .env.`,
          );
          return 0;
        }
      }
      console.log('No private message arrived.');
      return 1;
    }

    const owner = config.TELEGRAM_OWNER_CHAT_ID;
    if (owner === undefined) {
      console.error(
        'TELEGRAM_OWNER_CHAT_ID is not set in .env: without it the bot would answer no one. Run: npm run telegram -- whoami',
      );
      return 1;
    }
    const bot = makeBot(api, owner);
    const receiver = (): RelayReceiver | undefined =>
      client
        ? new RelayReceiver({
            client,
            receive: (u) => bot.receive(u),
            // Lost notes are the one thing always told: in Telegram (sendMessage does not go through the relay).
            tellEvicted: async (e, cap) => {
              const text = evictedNotice(e, cap);
              console.error(`${stamp()} ${text.split('\n')[0] ?? ''}`);
              await api.sendMessage(owner, text);
            },
            log,
          })
        : undefined;

    if (positionals[0] === 'relay') {
      if (!relay || !client || !webhookUrl) {
        console.error(
          'The relay is not configured: TELEGRAM_RELAY_URL, TELEGRAM_WEBHOOK_SECRET and RELAY_DRAIN_TOKEN in .env (specs/M10-telegram-relay.md).',
        );
        return 1;
      }
      const sub = positionals[1];
      if (sub === 'status') {
        const info = await api.getWebhookInfo();
        console.log(
          info.url
            ? info.url === webhookUrl
              ? 'Updates come through the relay (webhook set).'
              : `A webhook is set, but not to this relay: ${info.url}`
            : 'Updates come by long polling (no webhook).',
        );
        console.log(`Waiting at Telegram: ${String(info.pending_update_count)}.`);
        if (info.last_error_date)
          console.log(
            `Last error delivering to the webhook: ${new Date(info.last_error_date * 1000).toISOString()} ${info.last_error_message ?? ''}`,
          );
        try {
          const r = await client.drain(-1);
          console.log(
            `The relay answers. It holds ${String(r.held)} update(s) of at most ${String(r.cap)}${r.newest ? `, newest received ${r.newest}` : ''}.`,
          );
          console.log(
            r.evicted.total === 0
              ? 'Dropped because it was full: none.'
              : `DROPPED BECAUSE IT WAS FULL: ${String(r.evicted.total)} update(s) since it started${
                  r.evicted.untold > 0
                    ? `; ${String(r.evicted.untold)} not yet told in Telegram (received ${r.evicted.untold_from ?? '?'} to ${r.evicted.untold_to ?? '?'}): the bot tells them at its next drain`
                    : ', all told in Telegram'
                }.`,
          );
        } catch (err) {
          console.log(
            `The relay does not answer: ${err instanceof Error ? err.message : 'error'}.`,
          );
        }
        return 0;
      }
      if (sub === 'on') {
        try {
          const r = await client.drain(-1);
          console.log(`The relay answers (holding ${String(r.held)}).`);
        } catch (err) {
          console.error(
            `Not switched: ${err instanceof Error ? err.message : 'error'}. Long polling goes on as before.`,
          );
          return 1;
        }
        await api.setWebhook({ url: webhookUrl, secretToken: relay.secret });
        const info = await api.getWebhookInfo();
        console.log(
          `Telegram now delivers to ${info.url}. Long polling has stopped; a running bot switches to the relay at once (its poll is refused) and pushes resume. To go back: npm run telegram -- relay off.`,
        );
        return 0;
      }
      if (sub === 'off' || sub === 'drain') {
        if (sub === 'off') {
          await api.deleteWebhook();
          console.log(
            'Webhook deleted. Telegram holds new messages for long polling again (nothing pending was dropped).',
          );
        }
        const restart = sub === 'off' && jobState(LAUNCHD_BOT_LABEL).loaded;
        if (restart) {
          // Waits until it has exited: two processes must not drain the relay at once.
          bootout(LAUNCHD_BOT_LABEL);
          console.log('The launchd bot is stopped while the relay is drained.');
        }
        let code = 0;
        try {
          const n = await receiver()?.drainAll();
          console.log(
            `Drained the relay: ${String(n ?? 0)} update(s) handled. It holds nothing now.`,
          );
        } catch (err) {
          code = 1;
          console.error(
            `The relay could not be drained: ${err instanceof Error ? err.message : 'error'}. What it holds stays there: run npm run telegram -- relay drain when it answers (the bot also tries at each start, and every 15 minutes).`,
          );
        }
        if (restart) {
          if (existsSync(botPlist) && launchctl('bootstrap', domain, botPlist).ok)
            console.log('The launchd bot is started again: it long-polls from the same cursor.');
          else
            console.error(
              `The launchd bot did not start again: launchctl bootstrap ${domain} ${botPlist}`,
            );
        } else if (sub === 'off')
          console.log(
            'No launchd bot was running: start the bot (npm run telegram) and it long-polls.',
          );
        return code;
      }
      console.error(USAGE);
      return 2;
    }
    if (positionals.length > 0) {
      console.error(USAGE);
      return 2;
    }

    const run = { stopping: false };
    const stop = (): void => {
      run.stopping = true;
      console.log('Stopping after the current poll...');
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);

    /** Which way updates come: what Telegram says, never a flag that could disagree with it. */
    const mode = async (): Promise<'poll' | 'relay'> => {
      let backoff = 5;
      for (;;) {
        try {
          const info = await api.getWebhookInfo();
          if (!info.url) return 'poll';
          if (info.url !== webhookUrl)
            throw new Error(
              `A webhook is set to ${info.url}, which is not this relay (TELEGRAM_RELAY_URL). Fix .env, or remove it: npm run telegram -- relay off`,
            );
          return 'relay';
        } catch (err) {
          if (!(err instanceof TelegramApiError)) throw err;
          console.error(
            `${stamp()} getWebhookInfo failed: ${err.message}; retrying in ${String(backoff)}s`,
          );
          await sleep(backoff * 1000, run);
          if (run.stopping) return 'poll';
          backoff = Math.min(backoff * 2, 300);
        }
      }
    };

    let current = await mode();
    await bot.startupCheck({ relay: current === 'relay' });
    console.log(
      `Telegram intake running (${current === 'relay' ? 'through the relay' : 'long polling'}). Ctrl-C to stop.`,
    );
    // The page's changes, shown here, between long polls.
    const sync = (async () => {
      let since = new Date().toISOString();
      while (!run.stopping) {
        try {
          since = await bot.syncOnce(since);
        } catch (err) {
          console.error(`${stamp()} sync failed: ${err instanceof Error ? err.name : 'error'}`);
        }
        await new Promise((r) => setTimeout(r, SYNC_MS));
      }
    })();

    /** Through the relay until the webhook is removed (relay off) or Ctrl-C. */
    const viaRelay = async (): Promise<void> => {
      const r = receiver();
      if (!r) return;
      const health = new RelayHealth(new Date());
      r.start();
      while (!run.stopping) {
        try {
          const info = await api.getWebhookInfo();
          if (!info.url) {
            log(
              'telegram: the webhook was removed; draining the relay once more, then long polling',
            );
            await r.wake();
            break;
          }
          const notice = health.check(info, new Date());
          if (notice) {
            log('telegram: the relay is not receiving; told');
            await api.sendMessage(owner, notice);
          }
        } catch (err) {
          console.error(
            `${stamp()} webhook check failed: ${err instanceof Error ? err.message : 'error'}`,
          );
        }
        await sleep(WEBHOOK_CHECK_MS, run);
      }
      await r.stop();
    };

    /** Long polling until a webhook is set (relay on: Telegram refuses the poll with 409) or Ctrl-C. */
    const byPolling = async (): Promise<void> => {
      // What a `relay off` could not drain: before the first poll, then every 15 minutes until it is empty.
      let leftover = client !== undefined;
      let nextLeftover = 0;
      let backoff = 5;
      while (!run.stopping) {
        if (leftover && Date.now() >= nextLeftover) {
          try {
            const n = (await receiver()?.drainAll()) ?? 0;
            if (n > 0) log(`relay: ${String(n)} update(s) left in the relay handled`);
            leftover = false;
          } catch (err) {
            log(
              `relay: could not drain what it may hold: ${err instanceof Error ? err.message : 'error'}`,
            );
            nextLeftover = Date.now() + LEFTOVER_RETRY_MS;
          }
        }
        try {
          const n = await bot.pollOnce(POLL_SECONDS);
          if (n > 0) log(`handled ${String(n)} update(s)`);
          backoff = 5;
        } catch (err) {
          const what =
            err instanceof TelegramApiError
              ? err.message
              : err instanceof Error
                ? err.name
                : 'error';
          if (err instanceof TelegramApiError && / 409 /.test(err.message)) {
            log('telegram: a webhook is set; switching');
            return;
          }
          console.error(`${stamp()} poll failed: ${what}; retrying in ${String(backoff)}s`);
          await sleep(backoff * 1000, run);
          backoff = Math.min(backoff * 2, 300);
        }
      }
    };

    // Read through a function: the loops below change it while this one waits.
    const stopping = (): boolean => run.stopping;
    while (!stopping()) {
      if (current === 'relay') await viaRelay();
      else await byPolling();
      if (!stopping()) {
        current = await mode();
        log(`telegram: now ${current === 'relay' ? 'through the relay' : 'long polling'}`);
      }
    }
    await sync;
    return 0;
  },
  undefined,
  [IntakeModule],
  // The bot is not one typed command: its writes declare themselves (the note), or are refused.
  false,
);
