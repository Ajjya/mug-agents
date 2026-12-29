import { execFileSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { MongoClient } from 'mongodb';
import { loadConfig } from '../src/config/config.module.js';
import type { AppConfig } from '../src/config/env.schema.js';
import { eventMailReaderFor } from '../src/events/event-mail.js';
import { DailyFiles } from '../src/intake/daily-supervisor.js';
import { mailAge } from '../src/intake/mail/report.js';
import {
  dailyLine,
  jobWord,
  parsePs,
  render,
  when,
  whose,
  type Line,
  type Mark,
  type Proc,
} from '../src/status/status.js';
import { RelayClient } from '../src/telegram/relay.js';
import { HttpTelegramApi } from '../src/telegram/telegram-api.js';
import { JOBS, jobState } from './launchd.js';

/**
 * `npm run status`: is anything not working? One line each, no detail, nothing written. Needs no database to run: a
 * MongoDB that is down is one of the lines. Exits 1 when any line is ✗.
 */

const TIMEOUT_MS = 4_000;
const within = <T>(p: Promise<T>, ms = TIMEOUT_MS): Promise<T> =>
  Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => {
        reject(new Error('no answer'));
      }, ms).unref(),
    ),
  ]);
const why = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const line = (name: string, mark: Mark, text: string): Line => ({ name, mark, text });

/** This repo's bots and pages, whoever started them: another project's `dist/main.js` is not ours. */
function ourProcesses(): Proc[] {
  const repo = process.cwd();
  const run = (cmd: string, args: string[]): string => {
    try {
      return execFileSync(cmd, args, {
        encoding: 'utf8',
        env: { ...process.env, LC_ALL: 'C' },
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return '';
    }
  };
  return parsePs(run('ps', ['-axww', '-o', 'pid=,lstart=,command='])).filter((p) =>
    isAbsolute(p.script)
      ? p.script.startsWith(`${repo}/`)
      : run('lsof', ['-a', '-p', String(p.pid), '-d', 'cwd', '-Fn'])
          .split('\n')
          .includes(`n${repo}`),
  );
}

async function main(): Promise<number> {
  const now = new Date();
  let config: AppConfig | undefined;
  let configError: string | undefined;
  try {
    config = loadConfig();
  } catch (err) {
    configError = why(err).split('\n')[0];
  }
  const tz = config?.EVENT_TIME_ZONE ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const port = config?.PORT ?? 3000;
  const lines: Line[] = [];
  if (configError) lines.push(line('.env', 'bad', configError));

  // MongoDB, and the age of the newest mail, through one short connection.
  const mongo = (async (): Promise<{ db: Line; mail: Line }> => {
    if (!config)
      return {
        db: line('MongoDB', 'bad', 'not checked: .env does not load'),
        mail: line('Mail', 'bad', 'not checked'),
      };
    const client = new MongoClient(config.MONGODB_URI, {
      serverSelectionTimeoutMS: 2_500,
      connectTimeoutMS: 2_500,
    });
    try {
      await within(client.db(config.MONGODB_DB).command({ ping: 1 }));
      const db = client.db(config.MONGODB_DB);
      const reader = eventMailReaderFor(db);
      const newest = await within(reader.newestReceivedAt(now));
      // Whether the poll works is the Daily line's to say; only the age is used here.
      const age = mailAge(newest, now, config.MAIL_STALE_DAYS, true);
      return {
        db: line('MongoDB', 'ok', 'up'),
        mail: line(
          'Mail',
          age.stale ? 'bad' : 'ok',
          !newest
            ? 'none ever stored'
            : `last arrived ${age.days === 0 ? 'less than a day ago' : `${String(age.days)} ${age.days === 1 ? 'day' : 'days'} ago`} (${when(newest, now, tz)})${age.stale ? ': if Daily is ok, check the Gmail filter' : ''}`,
        ),
      };
    } catch (err) {
      return {
        db: line('MongoDB', 'bad', `down (${why(err).slice(0, 60)})`),
        mail: line('Mail', 'bad', 'not checked: MongoDB is down'),
      };
    } finally {
      await client.close().catch(() => undefined);
    }
  })();

  // The page: its readiness check (503 when its MongoDB is down).
  const page = (async (): Promise<Line> => {
    const url = `http://127.0.0.1:${String(port)}`;
    try {
      const res = await fetch(`${url}/health/ready`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.ok) return line('The page', 'ok', `up at ${url}`);
      return line(
        'The page',
        'bad',
        `answers at ${url}, but not ready (HTTP ${String(res.status)})`,
      );
    } catch {
      return line('The page', 'bad', `not answering at ${url}`);
    }
  })();

  // The relay, and which way Telegram delivers.
  const relay = (async (): Promise<Line> => {
    const url = config?.TELEGRAM_RELAY_URL;
    const token = config?.TELEGRAM_BOT_TOKEN;
    const drainToken = config?.RELAY_DRAIN_TOKEN;
    if (!url || !drainToken) return line('Relay', 'off', 'not configured (long polling)');
    if (!token) return line('Relay', 'bad', 'not checked: TELEGRAM_BOT_TOKEN is not set');
    let via: string;
    let mark: Mark = 'ok';
    try {
      const info = await within(new HttpTelegramApi(token).getWebhookInfo());
      if (!info.url) via = 'not in use: long polling';
      else if (info.url !== `${url}/telegram`) {
        via = 'a webhook is set to something else';
        mark = 'bad';
      } else {
        via = 'in use';
        if (info.last_error_date && now.getTime() / 1000 - info.last_error_date < 3_600) {
          via += `; Telegram cannot deliver to it (${info.last_error_message ?? 'error'})`;
          mark = 'bad';
        }
      }
    } catch (err) {
      return line('Relay', 'bad', `Telegram does not answer (${why(err).slice(0, 60)})`);
    }
    try {
      const r = await within(new RelayClient(url, drainToken).drain(-1));
      const dropped = r.evicted.untold > 0;
      return line(
        'Relay',
        dropped ? 'bad' : mark,
        `${via}; answers, holds ${String(r.held)}${dropped ? `; ${String(r.evicted.untold)} DROPPED, not yet told` : ''}`,
      );
    } catch (err) {
      return line(
        'Relay',
        via === 'in use' ? 'bad' : 'off',
        `${via}; does not answer (${why(err).slice(0, 50)})`,
      );
    }
  })();

  // launchd, and whose the bot and the page are: its own, or started outside it.
  const jobs = JOBS.map((j) => ({ ...j, state: jobState(j.label) }));
  const procs = ourProcesses();
  const owner = (kind: Proc['kind']): ReturnType<typeof whose> =>
    whose(
      procs.filter((p) => p.kind === kind),
      jobs.find((j) => j.name === kind)?.state,
      now,
      tz,
    );
  const bot = owner('bot');
  const web = owner('web');
  const botLine = bot
    ? line('The bot', bot.mark, `running, ${bot.text}`)
    : line('The bot', 'bad', 'not running');
  // A job not installed is a fault even while that thing runs outside launchd: it would not come back after a restart.
  const words = jobs.map((j) => ({ name: j.name, ...jobWord(j.state, j.keepAlive) }));
  const launchdLine = line(
    'launchd',
    words.some((w) => w.mark === 'bad') ? 'bad' : 'ok',
    words.map((w) => `${w.name} ${w.text}`).join(' · '),
  );

  const daily = dailyLine(
    new DailyFiles(join(process.cwd(), 'private', 'daily')).current(),
    now,
    tz,
  );

  const [m, p, r] = await Promise.all([mongo, page, relay]);
  const pageLine = line(
    p.name,
    p.mark === 'ok' && web ? web.mark : p.mark,
    `${p.text}, ${web?.text ?? (p.mark === 'ok' ? 'started outside launchd (process not found)' : 'not running')}`,
  );
  lines.push(
    m.db,
    pageLine,
    botLine,
    launchdLine,
    r,
    line('Daily', daily.mark, daily.text),
    m.mail,
  );
  console.log(render(lines));
  return lines.some((l) => l.mark === 'bad') ? 1 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(why(err));
    process.exitCode = 1;
  },
);
