import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { Db } from 'mongodb';
import { eventMailReaderFor } from '../src/events/event-mail.js';
import { deckDay, DeckMemoryFile } from '../src/deck/deck-daily.js';
import { DeckService } from '../src/deck/deck.service.js';
import { utcToLocal } from '../src/events/local-time.js';
import { Closing } from '../src/events/closing.js';
import { Publications } from '../src/events/publications.js';
import { expenseDay, type ExpenseDay } from '../src/events/expense-daily.js';
import { reportState } from '../src/events/expense-guards.js';
import { leftBlank, makeReport, reportInputOf } from '../src/events/expense-produce.js';
import { inboxOwners } from '../src/events/receipt-files.js';
import { workList } from '../src/events/work-list.js';
import { recordContextLoader } from '../src/events/record-context.js';
import {
  ORGANISATIONS_REPOSITORY,
  type OrganisationsRepository,
} from '../src/repositories/organisations.repository.js';
import {
  SPEAKERS_REPOSITORY,
  type SpeakersRepository,
} from '../src/repositories/speakers.repository.js';
import { ThreadBusyError, MongoThreadLock, withLock } from '../src/graph/thread-lock.js';
import { formatPollReport, formatRelink, formatResync } from '../src/inbox/format.js';
import type { GmailClient } from '../src/inbox/gmail.transport.js';
import { GMAIL_CLIENT, INBOX_CONFIG, InboxModule } from '../src/inbox/inbox.module.js';
import { InboxService } from '../src/inbox/inbox.service.js';
import { loadConfig } from '../src/config/config.module.js';
import {
  DailyFiles,
  pollAlarm,
  superviseDaily,
  waitUntilAwake,
} from '../src/intake/daily-supervisor.js';
import {
  botPlist,
  dailyPlist,
  LAUNCHD_BOT_LABEL,
  LAUNCHD_LABEL,
  LAUNCHD_WEB_LABEL,
  parseAt,
  runDaily,
  webPlist,
} from '../src/intake/daily.js';
import { INTAKE_WORLD, IntakeModule, mailPassFor } from '../src/intake/intake.module.js';
import { ProposalService, type IntakeWorld } from '../src/intake/proposal.service.js';
import { MongoIntakeSettings, SETTING } from '../src/intake/settings.js';
import { STRUCTURED_CALL } from '../src/llm/llm.module.js';
import type { StructuredCall } from '../src/llm/structured.js';
import { MONGO_DB } from '../src/mongo/tokens.js';
import { sweepStaged } from '../src/events/staging.js';
import { MongoProposalsRepository } from '../src/intake/proposals.repository.js';
import { assertGitIgnored } from '../src/privacy/git-ignored.js';
import { declareWrite } from '../src/record/provenance.js';
import {
  MongoTelegramCursorRepository,
  MongoTelegramMessagesRepository,
} from '../src/repositories/telegram.repository.js';
import { TelegramBot } from '../src/telegram/bot.js';
import { HttpTelegramApi } from '../src/telegram/telegram-api.js';
import { bootApp } from './cli.js';
import { agentsDir, bootout, domain, JOBS, launchctl, plistPath } from './launchd.js';

const USAGE = `Usage: npm run daily [-- install [--at HH:MM] [--no-bot] [--no-web] | uninstall | digest on|off|status]

The daily loop (M9), one run: inbox poll (fetch, store, triage), relink, the mail pass (once enabled with
npm run mail -- enable), and a report to private/daily/<day>.md. Running it twice does nothing twice: a message read
for facts is never sent to the model again, and a fact already proposed is not proposed again.

Silent when there is nothing: what reaches Telegram is the proposals (sent by the bot, and sent again each day while
unanswered), a failure (once a day; in
capitals once the inbox poll has not completed in 3 runs running), and mail that has stopped arriving for more than MAIL_STALE_DAYS days (once a day while it lasts). With the digest on,
each run also sends a few lines of counts: new mail, tasks raised, linked to events, the age of the last mail, and
proposals made. The full report stays in private/daily/.

  (no command)            one run now
  install [--at 07:00]    launchd jobs on this Mac: the daily run at that local time (default 07:00), and two kept
                          running: the Telegram bot (--no-bot to leave it out) and the page at http://127.0.0.1:3000
                          (--no-web to leave it out). A job left out is removed if it was installed. Runs launchctl
                          bootstrap; install again after a code change to restart the bot and the page.
  uninstall               removes all three jobs. Whether they run: npm run status
  digest on|off|status    the Telegram digest of each run (a setting in the database; off until turned on)`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: 'boolean', short: 'h' },
    at: { type: 'string', default: '07:00' },
    'no-bot': { type: 'boolean' },
    'no-web': { type: 'boolean' },
    'if-due': { type: 'boolean' },
  },
});

const WATCHDOG_MINUTES = 90;
/** Longer than the background wakes of a sleeping Mac (seconds); at login it also lets MongoDB come up first. */
const AWAKE_MS = 60_000;

const INBOX_AGENT = {
  via: 'agent',
  source: { kind: 'agent', name: 'the daily run: inbox' },
} as const;

function launchd(command: 'install' | 'uninstall'): number {
  const repo = process.cwd();
  const remove = (label: string): void => {
    bootout(label);
    if (existsSync(plistPath(label))) {
      rmSync(plistPath(label));
      console.log(`${label}: removed`);
    }
  };
  if (command === 'uninstall') {
    for (const { label } of JOBS) remove(label);
    console.log('No job is left: nothing starts by itself any more.');
    return 0;
  }
  // install: exactly the jobs asked for; one left out by --no-bot or --no-web is removed if it was there.
  const at = parseAt(values.at);
  if (typeof at === 'string') {
    console.error(at);
    return 2;
  }
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(join(repo, 'private', 'daily'), { recursive: true });
  const o = { node: process.execPath, repo };
  const jobs: [string, string | undefined][] = [
    [LAUNCHD_LABEL, dailyPlist({ ...o, ...at })],
    [LAUNCHD_BOT_LABEL, values['no-bot'] ? undefined : botPlist(o)],
    [LAUNCHD_WEB_LABEL, values['no-web'] ? undefined : webPlist(o)],
  ];
  let failed = 0;
  for (const [label, xml] of jobs) {
    if (xml === undefined) {
      remove(label);
      continue;
    }
    if (!bootout(label)) {
      failed++;
      console.error(
        `${label}: NOT installed: the old job did not stop within 30 s. Run install again.`,
      );
      continue;
    }
    writeFileSync(plistPath(label), xml);
    const r = launchctl('bootstrap', domain, plistPath(label));
    if (r.ok) console.log(`${label}: written to ${plistPath(label)}, loaded`);
    else {
      failed++;
      console.error(`${label}: written, but NOT loaded (${r.out.trim()})`);
    }
  }
  if (failed > 0) return 1;
  console.log(
    `The daily run is at ${values.at} local time. The jobs run the compiled scripts, which any npm run command rebuilds; the bot and the page keep the code they started with: after a change, install again. npm run status: whether everything is up.`,
  );
  return 0;
}

const command = positionals[0];
if (values.help) console.log(USAGE);
else if (command === 'install' || command === 'uninstall') process.exitCode = launchd(command);
else if (command === 'digest') void digestSetting(positionals[1]);
else if (command) {
  console.error(USAGE);
  process.exitCode = 2;
} else void supervised();

/** `digest on|off|status`: the setting the daily run reads; no code change to turn the digest off later. */
async function digestSetting(to: string | undefined): Promise<void> {
  if (to !== 'on' && to !== 'off' && to !== 'status') {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  process.exitCode = await bootApp(async (app) => {
    const settings = new MongoIntakeSettings(app.get<Db>(MONGO_DB, { strict: false }));
    if (to !== 'status') await settings.set(SETTING.dailyDigest, to === 'on' ? 'true' : 'false');
    const on = (await settings.get(SETTING.dailyDigest)) === 'true';
    console.log(
      on
        ? 'The daily digest is ON: each daily run sends its counts to Telegram (npm run daily -- digest off).'
        : 'The daily digest is OFF: Telegram hears only proposals (again each day while unanswered), failures and stale mail.',
    );
    return 0;
  });
}

/**
 * The run, inside the supervisor (src/intake/daily-supervisor.ts): its start and outcome go to a file before the app
 * boots and after it stops, and a failure reaches Telegram with the token from .env, whether or not Mongo answered.
 */
async function supervised(): Promise<void> {
  // launchd's starts only: a run typed by hand has someone at the Mac.
  if (values['if-due'])
    await waitUntilAwake({
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      steadyMs: AWAKE_MS,
    });
  // And no idle sleep until this process ends (a closed lid still sleeps). Without it the run goes on regardless.
  spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' })
    .on('error', () => undefined)
    .unref();
  // Nothing here touches the database: the config may not even load, and Mongo may be down.
  let tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    tz = loadConfig().EVENT_TIME_ZONE;
  } catch {
    // A config that does not load is the run's failure to report, below; the Mac's own zone will do here.
  }
  const localDay = (d: Date): string => utcToLocal(d.toISOString(), tz).day;
  const dir = join(process.cwd(), 'private', 'daily');
  mkdirSync(dir, { recursive: true });
  assertGitIgnored(join(dir, 'state.json'));
  const files = new DailyFiles(dir);
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const owner = Number(process.env.TELEGRAM_OWNER_CHAT_ID);
  const send =
    token && Number.isInteger(owner)
      ? async (text: string): Promise<void> => {
          await new HttpTelegramApi(token).sendMessage(owner, text);
        }
      : undefined;
  // A run that hangs (a model call that never returns, a Mongo that accepts and never answers) is stopped and told.
  const watchdog = setTimeout(() => {
    const state = files.current();
    const alarm = pollAlarm(state.poll, new Date());
    const text = `${alarm ? `${alarm} ` : ''}The daily run FAILED: it was still running after ${String(WATCHDOG_MINUTES)} minutes and was stopped. What went wrong: private/daily/runs.log`;
    files.save({
      ...state,
      ...(state.lastRun
        ? {
            lastRun: {
              ...state.lastRun,
              finishedAt: new Date().toISOString(),
              outcome: 'failed',
              failed: ['timed out'],
            },
          }
        : {}),
    });
    files.log(
      `${state.lastRun?.startedAt ?? '?'} FAILED: timed out after ${String(WATCHDOG_MINUTES)} minutes`,
    );
    void (send ? send(text) : Promise.resolve())
      .catch(() => {
        files.save({ ...files.current(), undelivered: [...files.current().undelivered, text] });
      })
      .finally(() => process.exit(1));
  }, WATCHDOG_MINUTES * 60_000);
  const r = await superviseDaily({
    files,
    run: () => runOnce(),
    ...(send ? { send } : {}),
    now: () => new Date(),
    localDay,
    gapHours: 36,
    ifDue: values['if-due'] === true,
    pid: process.pid,
    warn: (line) => {
      console.error(line);
    },
  });
  clearTimeout(watchdog);
  for (const t of r.told) console.log(`Told Telegram: ${t}`);
  process.exitCode = r.code;
}

async function runOnce(): Promise<{ failed: string[]; skipped?: string }> {
  let out: { failed: string[]; skipped?: string } = { failed: [] };
  await bootApp(
    async (app, config) => {
      const db = app.get<Db>(MONGO_DB, { strict: false });
      const inbox = app.get(InboxService, { strict: false });
      const reader = eventMailReaderFor(db);
      const settings = new MongoIntakeSettings(db);
      const tz = config.EVENT_TIME_ZONE;
      const token = config.TELEGRAM_BOT_TOKEN;
      const owner = config.TELEGRAM_OWNER_CHAT_ID;
      const api = token ? new HttpTelegramApi(token) : undefined;
      const load = recordContextLoader(
        db,
        config,
        app.get<OrganisationsRepository>(ORGANISATIONS_REPOSITORY, { strict: false }),
        app.get<SpeakersRepository>(SPEAKERS_REPOSITORY, { strict: false }),
        process.cwd(),
      );
      const lock = new MongoThreadLock(db, 2 * 3_600_000);
      const files = new DailyFiles(join(process.cwd(), 'private', 'daily'));
      let reports: ExpenseDay | undefined;
      try {
        return await withLock(lock, 'daily', async () => {
          const r = await runDaily({
            // The inbox's own steps, as the scheduled job: any record write they make is declared as that agent.
            poll: () =>
              declareWrite(INBOX_AGENT, async () => {
                const label = app.get<{ label: string }>(INBOX_CONFIG, { strict: false });
                const p = await inbox
                  .poll({})
                  .finally(() => app.get<GmailClient>(GMAIL_CLIENT, { strict: false }).close());
                return {
                  lines: formatPollReport(p, { dryRun: false, label: label.label }),
                  stored: p.stored.length,
                  tasksRaised: p.tasks.raised,
                  ...(p.cursorReset ? { resync: formatResync(p, p.cursorReset) } : {}),
                };
              }),
            relink: () =>
              declareWrite(INBOX_AGENT, async () => {
                const r = await inbox.relink({});
                const b = r.events.byRule;
                return { lines: formatRelink(r), linked: b.thread + b.external_id + b.alias };
              }),
            mailPass: () =>
              mailPassFor(
                db,
                config,
                app.get<StructuredCall>(STRUCTURED_CALL, { strict: false }),
                app.get<IntakeWorld>(INTAKE_WORLD, { strict: false }),
                app.get(ProposalService, { strict: false }),
              ).run({ mode: 'live' }),
            decks: async () => {
              const world = app.get<IntakeWorld>(INTAKE_WORLD, { strict: false });
              const contexts = [];
              for (const e of await world.events()) contexts.push(await load(e));
              return await deckDay(
                contexts,
                new DeckService(config),
                new DeckMemoryFile(),
                new Date(),
                // A sync client acts some seconds after a write.
                () => new Promise((r) => setTimeout(r, 30_000)),
              );
            },
            expenses: async () => {
              const contexts = [];
              for (const e of await app.get<IntakeWorld>(INTAKE_WORLD, { strict: false }).events())
                contexts.push(await load(e));
              const now = new Date();
              const publications = app.get(Publications, { strict: false });
              reports = await expenseDay(contexts, {
                make: (ctx) =>
                  makeReport(reportInputOf(ctx, config, now, process.cwd()), (made) =>
                    publications.handOverReport(ctx, made, 'the daily run: expense report'),
                  ),
                blank: (ctx) => leftBlank(reportInputOf(ctx, config, now, process.cwd()).organiser),
                inbox: inboxOwners(await new MongoProposalsRepository(db).list()),
                root: process.cwd(),
                now,
              });
              return reports;
            },
            staging: async () =>
              sweepStaged(await new MongoProposalsRepository(db).list(), {
                root: process.cwd(),
                now: new Date(),
              }),
            work: () =>
              workList({
                events: () => app.get<IntakeWorld>(INTAKE_WORLD, { strict: false }).events(),
                context: load,
                receipts: (e) => {
                  const state = reportState(e, process.cwd());
                  return { ...state, refused: reports?.refused.get(e._id) ?? state.refused ?? 0 };
                },
                now: new Date(),
              }),
            lists: files,
            ...(api && owner !== undefined
              ? {
                  // Sends only: this one never polls, so it does not compete with the running bot for updates.
                  askAgain: (except: readonly string[]) =>
                    new TelegramBot({
                      api,
                      cursor: new MongoTelegramCursorRepository(db),
                      messages: new MongoTelegramMessagesRepository(db),
                      intake: app.get(ProposalService, { strict: false }),
                      publications: app.get(Publications, { strict: false }),
                      closing: app.get(Closing, { strict: false }),
                      ownerChatId: owner,
                      now: () => new Date(),
                      log: (l) => {
                        console.log(l);
                      },
                    }).askAgain(except),
                }
              : {}),
            newestMail: () => reader.newestReceivedAt(new Date()),
            settings,
            notices: files,
            polls: files,
            notify: async (text) => {
              if (api && owner !== undefined) await api.sendMessage(owner, text);
              else console.error('Telegram is not configured: this notice was not sent.');
            },
            staleDays: config.MAIL_STALE_DAYS,
            now: () => new Date(),
            localDay: (d) => utcToLocal(d.toISOString(), tz).day,
          });
          const day = utcToLocal(new Date().toISOString(), tz).day;
          const file = join(process.cwd(), 'private', 'daily', `${day}.md`);
          assertGitIgnored(file);
          writeFileSync(file, `${r.lines.join('\n')}\n`);
          for (const l of r.lines) console.log(l);
          console.log(`\nSaved to ${file}`);
          out = { failed: r.failed };
          return 0;
        });
      } catch (err) {
        if (err instanceof ThreadBusyError) {
          console.log('Another daily run is in progress: this one does nothing.');
          out = { failed: [], skipped: 'another daily run held the lock' };
          return 0;
        }
        throw err;
      }
    },
    [InboxModule, IntakeModule],
  );
  return out;
}
