import type { DeckDay } from '../deck/deck-daily.js';
import type { ExpenseDay } from '../events/expense-daily.js';
import type { MailPassReport } from './mail/mail-pass.js';
import { mailAge, renderMailPass } from './mail/report.js';
import { comparedWith, remember, renderWork, type EventWork } from '../events/work-list.js';
import {
  failedSteps,
  pollAlarm,
  type DailyFiles,
  type NoticeDays,
  type PollHistory,
} from './daily-supervisor.js';
import { SETTING, type IntakeSettings } from './settings.js';

/**
 * M9: the daily loop, one run. In order: poll the inbox (fetch, store, triage), relink, the mail pass (when enabled),
 * then the report. Each step is tried even if an earlier one failed: a broken Gmail login must not stop relinking or
 * the sweep of open proposals.
 *
 * It is silent when there is nothing. What reaches the phone is: the proposals themselves (the bot sends them; one
 * still unanswered is sent again each day, from here), mail
 * that has stopped arriving (once a day while it lasts, from here), and a failure (once a day, from the supervisor in
 * daily-supervisor.ts, which needs no database: a run that cannot even reach Mongo still says so), loudly when the
 * inbox poll has not completed for several runs running. The report always says whether the poll made progress.
 *
 * With the `daily.digest` setting on (npm run daily -- digest on), each run also sends a digest: a few lines of counts,
 * then the organiser's list, which carries nothing from the record. Never the report itself, which stays in private/daily/. The rules above still hold on top of it: a failure
 * heads the digest and the supervisor still tells it, and stale mail is the digest's loud line (sent once, not twice).
 */

export interface DailyDeps {
  /** `inbox poll`: lines of its own report, with what the digest counts. */
  poll: () => Promise<PollStep>;
  /** `inbox relink`: lines of its own report, with how many messages it linked to an event. */
  relink: () => Promise<RelinkStep>;
  mailPass: () => Promise<MailPassReport>;
  /** M12: rebuilds each upcoming event's deck and says what is blocked (deck-daily.ts). */
  decks?: () => Promise<DeckDay>;
  /** Makes the expense report of each past event that waits for one (events/expense-daily.ts). Before `work`. */
  expenses?: () => Promise<ExpenseDay>;
  /** Removes the staged files that are due (events/staging.ts). */
  staging?: () => Promise<{ lines: string[] }>;
  /** What the organiser can do, and what waits, across all events. */
  work?: () => Promise<EventWork[]>;
  /** The list as the last runs had it: the same file as the notices. */
  lists?: Pick<DailyFiles, 'list' | 'setList'>;
  /** Sends again, on Telegram, each proposal still unanswered, except those this run made. Returns how many. */
  askAgain?: (except: readonly string[]) => Promise<number>;
  /** When the newest stored message says it was sent. */
  newestMail: () => Promise<string | undefined>;
  settings: IntakeSettings;
  /** Which day each notice was last sent: a file, not the database (daily-supervisor.ts). */
  notices: NoticeDays;
  /** How the polls have gone, this run counted as not completed until it says otherwise: the same file. */
  polls: { poll(): PollHistory | undefined; pollCompleted(stored: number, at: Date): void };
  /** A message to the organiser's Telegram, outside the bot (it may not be running). */
  notify: (text: string) => Promise<void>;
  staleDays: number;
  now: () => Date;
  localDay: (d: Date) => string;
}

export interface PollStep {
  lines: string[];
  /** Messages stored by this poll. */
  stored: number;
  tasksRaised: number;
  /** Said in full when the poll had to list the whole label again. */
  resync?: string;
}

export interface RelinkStep {
  lines: string[];
  /** Messages linked to an event by this relink. */
  linked: number;
}

interface DailyResult {
  lines: string[];
  failed: string[];
  stale: boolean;
  /** What was sent to Telegram by this run itself (proposals go through the bot). */
  notified: string[];
  pass?: MailPassReport;
}

export async function runDaily(d: DailyDeps): Promise<DailyResult> {
  const failed: string[] = [];
  const notified: string[] = [];
  const today = d.localDay(d.now());
  const step = async <T extends { lines: string[] }>(
    name: string,
    fn: () => Promise<T>,
  ): Promise<{ lines: string[]; out?: T }> => {
    try {
      const out = await fn();
      return { lines: out.lines, out };
    } catch (err) {
      const what = err instanceof Error ? `${err.name}: ${err.message}` : 'error';
      failed.push(`${name}: ${what}`);
      return { lines: [`${name} FAILED: ${what}`] };
    }
  };
  const poll = await step('inbox poll', d.poll);
  if (poll.out) d.polls.pollCompleted(poll.out.stored, d.now());
  const history = d.polls.poll();
  const alarm = pollAlarm(history, d.now());
  // Measured after the poll: a poll that runs and stores nothing (a broken label, a revoked password) is caught too.
  const age = mailAge(await d.newestMail(), d.now(), d.staleDays, poll.out !== undefined);
  const relink = await step('relink', d.relink);
  const enabled = (await d.settings.get(SETTING.mailEnabled)) === 'true';
  let pass: MailPassReport | undefined;
  const passLines = enabled
    ? (
        await step('mail pass', async () => {
          pass = await d.mailPass();
          for (const f of pass.failures) failed.push(`mail pass, event ${f.eventId}: ${f.error}`);
          return { lines: renderMailPass(pass) };
        })
      ).lines
    : ['Mail pass: not enabled (npm run mail -- report, then npm run mail -- enable).'];
  const decks = d.decks ? await step('event decks', d.decks) : undefined;
  const deckLines = decks?.lines ?? [];
  for (const f of decks?.out?.failed ?? []) failed.push(`event decks: ${f}`);
  // The question itself has the event's title and the folder's name: it is in the report, and a notice carries nothing.
  const asks = decks?.out?.asks ?? 0;
  if (asks > 0) {
    const text = `${count(asks, 'deck was', 'decks were')} not rebuilt: there is a question for you in private/daily/${today}.md, under "Event decks".`;
    await d.notify(text);
    notified.push(text);
  }
  const expenses = d.expenses ? await step('expense reports', d.expenses) : undefined;
  for (const f of expenses?.out?.failed ?? []) failed.push(`expense reports: ${f}`);
  const staging = d.staging ? await step('staged files', d.staging) : undefined;
  // Once a day, however many times the run is started by hand.
  const askAgain = d.askAgain;
  const asked =
    askAgain && d.notices.get('unanswered') !== today
      ? await step('unanswered proposals', async () => {
          const n = await askAgain(pass?.proposals ?? []);
          if (n > 0) d.notices.set('unanswered', today);
          return {
            lines: [
              n > 0 ? `Asked again on Telegram: ${String(n)}.` : 'Nothing waits for your answer.',
            ],
          };
        })
      : undefined;
  // Read last, so what this run changed (an address relinked, a deck) is already in it.
  const readWork = d.work;
  const list = readWork
    ? await step('your list', async () => {
        const work = await readWork();
        const memory = d.lists?.list();
        const lines = renderWork(work, comparedWith(memory, today));
        d.lists?.setList(remember(memory, today, work));
        return { lines: lines.length > 0 ? lines : ['Nothing to do, and nothing waits.'] };
      })
    : undefined;
  const pollLines = poll.lines;
  const relinkLines = relink.lines;

  const lines = [
    `# Daily run, ${d.now().toISOString()}`,
    '',
    age.line,
    progressLine(poll.out?.stored, history, alarm),
    ...(poll.out?.resync ? [poll.out.resync] : []),
    ...(list ? ['', '## Your list', '', ...list.lines] : []),
    ...(expenses && expenses.lines.length > 0
      ? ['', '## Expense reports', '', ...expenses.lines]
      : []),
    '',
    '## Inbox poll',
    ...pollLines,
    '',
    '## Relink',
    ...relinkLines,
    '',
    ...passLines,
    ...(deckLines.length > 0 ? ['', '## Event decks', ...deckLines] : []),
    ...(staging ? ['', '## Staged files', ...staging.lines] : []),
    ...(asked ? ['', '## Waiting for your answer', ...asked.lines] : []),
  ];

  const digest = (await d.settings.get(SETTING.dailyDigest)) === 'true';
  if (digest) {
    // Stale mail is the digest's own loud line: one message, and the once-a-day notice counts as sent.
    const text = renderDigest({
      day: today,
      ...(poll.out ? { stored: poll.out.stored, tasksRaised: poll.out.tasksRaised } : {}),
      ...(relink.out ? { linked: relink.out.linked } : {}),
      age,
      pass: !enabled ? 'off' : pass ? pass.proposals.length : 'failed',
      failed,
      ...(alarm ? { alarm } : {}),
      storedNothing: history?.storedNothing ?? 0,
      ...(poll.out?.resync ? { resync: poll.out.resync } : {}),
      ...(list?.out ? { list: list.lines } : {}),
    });
    await d.notify(text);
    if (age.stale) d.notices.set('stale', today);
    notified.push(text);
  } else if (age.stale && d.notices.get('stale') !== today) {
    const text = `Mail: ${age.line} The daily run polled at ${d.now().toISOString().slice(11, 16)} UTC.`;
    await d.notify(text);
    d.notices.set('stale', today);
    notified.push(text);
  }
  // A failure is told by the supervisor, after the run, with whatever else went wrong (it needs no database).
  return { lines, failed, stale: age.stale, notified, ...(pass ? { pass } : {}) };
}

/** Whether this run's poll moved: it stored mail, had nothing to store, or did not get to the end. */
function progressLine(
  stored: number | undefined,
  history: PollHistory | undefined,
  alarm: string | undefined,
): string {
  if (alarm) return alarm;
  if (stored === undefined)
    return `NO PROGRESS: the inbox poll did not complete (${count(history?.notCompleted ?? 1, 'run', 'runs')} running; last completed: ${history?.lastCompletedAt?.slice(0, 10) ?? 'not on record'}).`;
  if (stored > 0) return `The inbox poll completed: ${count(stored, 'new mail', 'new mails')}.`;
  return `The inbox poll completed with nothing new to store (${count(history?.storedNothing ?? 1, 'run', 'runs')} running).`;
}

// ---- the digest ------------------------------------------------------------------------------------------------

interface DigestFacts {
  /** The local day, YYYY-MM-DD. */
  day: string;
  /** Absent when the poll failed. */
  stored?: number;
  tasksRaised?: number;
  /** Absent when relink failed. */
  linked?: number;
  age: ReturnType<typeof mailAge>;
  /** Proposals made by the mail pass, or why there is no number. */
  pass: number | 'off' | 'failed';
  /** What failed, as the supervisor tells it. */
  failed: string[];
  /** The inbox poll has not completed for several runs: the first line, whatever else there is. */
  alarm?: string;
  /** Completed polls in a row that stored nothing. */
  storedNothing?: number;
  /** The poll was a resync: its line, as in the report. */
  resync?: string;
  /** The organiser's list (events/work-list.ts). Absent when it could not be read. */
  list?: string[];
}

export const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const count = (n: number, one: string, many: string): string =>
  `${String(n)} ${n === 1 ? one : many}`;

/**
 * The digest for the phone: a few lines of counts, then the organiser's list. Never the report: no message, no subject,
 * no relink detail. A failure is its first line, in capitals, and stale mail is said as loudly as in the report.
 */
export function renderDigest(f: DigestFacts): string {
  const [, m, dd] = /^\d{4}-(\d{2})-(\d{2})$/.exec(f.day) ?? [];
  const day = m && dd ? `${String(Number(dd))} ${MONTHS[Number(m) - 1] ?? m}` : f.day;
  const lines: string[] = f.alarm ? [f.alarm] : [];
  if (f.failed.length > 0) {
    lines.push(
      `Daily ${day} FAILED: ${failedSteps(f.failed).join(', ')}. The full report: private/daily/${f.day}.md`,
    );
  }
  const counts = [
    f.stored === undefined
      ? 'inbox poll failed'
      : `${count(f.stored, 'new mail', 'new mails')}${f.stored === 0 && (f.storedNothing ?? 0) > 1 ? ` (${String(f.storedNothing)} runs running)` : ''}, ${count(f.tasksRaised ?? 0, 'task raised', 'tasks raised')}`,
    f.linked === undefined ? 'relink failed' : `${String(f.linked)} linked to events`,
  ];
  lines.push(`Daily ${day} — ${counts.join(', ')}.`);
  if (f.resync) lines.push(f.resync);
  lines.push(
    f.age.stale || f.age.days === undefined
      ? f.age.line
      : `Last mail: ${f.age.days === 0 ? 'less than a day ago' : `${count(f.age.days, 'day', 'days')} ago`}.`,
  );
  lines.push(
    f.pass === 'off'
      ? 'Mail pass: not enabled.'
      : f.pass === 'failed'
        ? 'Mail pass FAILED: nothing proposed.'
        : f.pass === 0
          ? 'Nothing to propose.'
          : `${count(f.pass, 'proposal', 'proposals')} made: in the queue.`,
  );
  if (f.list) lines.push('', ...f.list);
  return lines.join('\n');
}

// ---- launchd -------------------------------------------------------------------------------------------------

export const LAUNCHD_LABEL = 'local.mug-agents.daily';
export const LAUNCHD_BOT_LABEL = 'local.mug-agents.telegram';
export const LAUNCHD_WEB_LABEL = 'local.mug-agents.web';

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** "07:00" -> { hour: 7, minute: 0 }, or why not. */
export function parseAt(at: string): { hour: number; minute: number } | string {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(at.trim());
  if (!m) return `"${at}" is not a time of day (HH:MM, 24-hour, local)`;
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

/**
 * The daily job: `node <repo>/dist-scripts/scripts/daily.js --if-due` at a local time, with the absolute node path
 * (launchd has no shell PATH), the repository as the working directory, and its output in private/daily/launchd.log.
 *
 * Missed runs (man launchd.plist): a job whose time passes while the Mac SLEEPS is started when it wakes, several
 * missed ones coalesced into one. A Mac that is OFF at that time does not run it at all. So the job is also started
 * at load (RunAtLoad: login, or after a restart), and `--if-due` makes that start do nothing when a run already
 * succeeded today. A day the Mac stays off is still a day with no run; the next run says so (no success for 36 hours).
 */
export function dailyPlist(o: {
  node: string;
  repo: string;
  hour: number;
  minute: number;
}): string {
  return plist({
    label: LAUNCHD_LABEL,
    args: [
      o.node,
      '--env-file-if-exists=.env',
      `${o.repo}/dist-scripts/scripts/daily.js`,
      '--if-due',
    ],
    repo: o.repo,
    log: `${o.repo}/private/daily/launchd.log`,
    extra: `  <key>RunAtLoad</key><true/>\n  <key>StartCalendarInterval</key>\n  <dict>\n    <key>Hour</key><integer>${String(o.hour)}</integer>\n    <key>Minute</key><integer>${String(o.minute)}</integer>\n  </dict>\n`,
  });
}

/** The bot, kept running (decided 16 Dec): the 07:00 proposals reach the phone without starting it by hand. */
export function botPlist(o: { node: string; repo: string }): string {
  return plist({
    label: LAUNCHD_BOT_LABEL,
    args: [o.node, '--env-file-if-exists=.env', `${o.repo}/dist-scripts/scripts/telegram.js`],
    repo: o.repo,
    log: `${o.repo}/private/daily/telegram.log`,
    extra: `  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n  <key>ThrottleInterval</key><integer>60</integer>\n`,
  });
}

/**
 * The page (M7), kept running like the bot: `dist-scripts/src/main.js`, which every `npm run` script command rebuilds
 * (as it does the bot's and the daily run's code). The app binds 127.0.0.1 only (src/web/listen.ts), and reads
 * web/index.html from its working directory, the repository. A start that fails (MongoDB not up yet at login) exits
 * and is started again a minute later.
 */
export function webPlist(o: { node: string; repo: string }): string {
  return plist({
    label: LAUNCHD_WEB_LABEL,
    args: [o.node, '--env-file-if-exists=.env', `${o.repo}/dist-scripts/src/main.js`],
    repo: o.repo,
    log: `${o.repo}/private/daily/web.log`,
    extra: `  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n  <key>ThrottleInterval</key><integer>60</integer>\n`,
  });
}

function plist(o: {
  label: string;
  args: string[];
  repo: string;
  log: string;
  extra: string;
}): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key><string>${esc(o.label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...o.args.map((a) => `    <string>${esc(a)}</string>`),
    '  </array>',
    `  <key>WorkingDirectory</key><string>${esc(o.repo)}</string>`,
    `  <key>StandardOutPath</key><string>${esc(o.log)}</string>`,
    `  <key>StandardErrorPath</key><string>${esc(o.log)}</string>`,
    o.extra.trimEnd(),
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}
