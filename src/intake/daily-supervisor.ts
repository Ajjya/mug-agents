import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { ListMemory } from '../events/work-list.js';

/**
 * M9: what stands around the daily run and needs NO database. The run itself boots the app and connects to Mongo
 * first; if Mongo is down at 07:00, nothing inside the run can say so. So this, outside it:
 *
 *  - records every run's start and outcome in a file (`private/daily/state.json`, and one line per run appended to
 *    `private/daily/runs.log`), written before the app boots and after it stops, whatever happened;
 *  - tells Telegram about a failure with the bot token and chat id from the environment (.env), through the Bot API
 *    directly: no Mongo, no Nest, no bot process;
 *  - notices what a single run cannot: the previous run started and never finished (killed, crashed, the Mac slept
 *    mid-run), or no run has succeeded for more than `gapHours` (the job did not fire: the Mac was off, launchd was
 *    not loaded, node moved);
 *  - keeps a notice that could not be sent (no network yet, just after wake) and sends it on the next run.
 *
 *  - counts the runs in a row whose inbox poll did not complete, and says so LOUDLY from the third (POLL_ALARM_RUNS):
 *    a run is counted when it starts and cleared when its poll completes, so one that was killed, hung or never
 *    reached the poll counts too.
 *
 * At most one failure notice a day, and one loud one; the stale-mail notice is the run's own, also once a day, through the same file.
 */

export interface RunRecord {
  startedAt: string;
  finishedAt?: string;
  outcome?: 'ok' | 'failed' | 'skipped';
  /** What failed, in words: a step, or the run itself ("could not start: connect ECONNREFUSED"). */
  failed?: string[];
  pid: number;
}

/** What the inbox polls of the runs so far came to. */
export interface PollHistory {
  /** Runs in a row, this one included, whose poll did not complete. */
  notCompleted: number;
  lastCompletedAt?: string;
  /** Completed polls in a row that stored nothing. Ordinary for days on end: reported, never an alarm by itself. */
  storedNothing: number;
}

/** One failure is a dead connection; three runs in a row are a fault that will not mend by itself. */
export const POLL_ALARM_RUNS = 3;

/** The loud line, or undefined while there is nothing to shout about. */
export function pollAlarm(p: PollHistory | undefined, now: Date): string | undefined {
  if (!p || p.notCompleted < POLL_ALARM_RUNS) return undefined;
  const days = p.lastCompletedAt
    ? Math.floor((now.getTime() - new Date(p.lastCompletedAt).getTime()) / 86_400_000)
    : undefined;
  return `MAIL IS NOT BEING READ: the inbox poll has not completed in ${String(p.notCompleted)} runs running (last completed: ${
    p.lastCompletedAt
      ? `${p.lastCompletedAt.slice(0, 10)}, ${String(days)} ${days === 1 ? 'day' : 'days'} ago`
      : 'not on record'
  }).`;
}

export interface DailyState {
  lastRun?: RunRecord;
  poll?: PollHistory;
  lastOkAt?: string;
  /** The local day each kind of notice was last sent. */
  notices: Partial<Record<NoticeKind, string>>;
  /** Notices that could not be delivered: sent first on the next run. */
  undelivered: string[];
  /** The organiser's list as the last runs had it, to mark what is new on it. */
  list?: ListMemory;
}

export type NoticeKind = 'failure' | 'stale' | 'poll' | 'unanswered';

export interface NoticeDays {
  get(kind: NoticeKind): string | undefined;
  set(kind: NoticeKind, day: string): void;
}

/** private/daily/state.json, read and nothing made. One that cannot be read counts as none. */
export function readDailyState(dir: string): DailyState {
  const none: DailyState = { notices: {}, undelivered: [] };
  const path = join(dir, 'state.json');
  if (!existsSync(path)) return none;
  try {
    return { ...none, ...(JSON.parse(readFileSync(path, 'utf8')) as Partial<DailyState>) };
  } catch {
    return none;
  }
}

/** The state file: written whole through a temporary file and a rename, so a crash mid-write leaves the old one. */
export class DailyFiles implements NoticeDays {
  private state: DailyState;
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
    this.state = this.read();
  }

  private get path(): string {
    return join(this.dir, 'state.json');
  }

  private read(): DailyState {
    return readDailyState(this.dir);
  }

  /** Read from the file each time: the supervisor and the run inside it each hold their own DailyFiles. */
  current(): DailyState {
    this.state = this.read();
    return structuredClone(this.state);
  }

  save(next: DailyState): void {
    this.state = structuredClone(next);
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
    renameSync(tmp, this.path);
  }

  log(line: string): void {
    appendFileSync(join(this.dir, 'runs.log'), `${line}\n`);
  }

  get(kind: NoticeKind): string | undefined {
    return this.current().notices[kind];
  }
  set(kind: NoticeKind, day: string): void {
    const state = this.current();
    this.save({ ...state, notices: { ...state.notices, [kind]: day } });
  }

  poll(): PollHistory | undefined {
    return this.current().poll;
  }
  list(): ListMemory | undefined {
    return this.current().list;
  }
  setList(list: ListMemory): void {
    this.save({ ...this.current(), list });
  }

  /** Written the moment the poll completes: whatever happens to the rest of the run, mail was read. */
  pollCompleted(stored: number, at: Date): void {
    const state = this.current();
    this.save({
      ...state,
      poll: {
        notCompleted: 0,
        lastCompletedAt: at.toISOString(),
        storedNothing: stored > 0 ? 0 : (state.poll?.storedNothing ?? 0) + 1,
      },
    });
  }
}

/**
 * Returns once the Mac has stayed awake for `steadyMs`. A sleeping Mac wakes in the background for a few seconds
 * every quarter of an hour or so (DarkWake), and launchd starts a missed job in the first of those: on 20 Dec 2026
 * the run began in a 2-second one, and its Gmail connection died in the sleep that followed. Sleep shows as a jump
 * of the clock between two ticks. The process sleeps with the Mac, so waiting costs nothing.
 */
export async function waitUntilAwake(d: {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  steadyMs: number;
}): Promise<void> {
  const tick = 5_000;
  let since = d.now();
  let last = since;
  while (last - since < d.steadyMs) {
    await d.sleep(tick);
    const now = d.now();
    if (now - last > 2 * tick) since = now;
    last = now;
  }
}

/**
 * Which steps failed, for Telegram: "inbox poll: Error: ..." is "inbox poll". A notice carries nothing: the error text
 * can hold what the record says (an event's title, a folder's name), and it is in runs.log and the day's report.
 */
export const failedSteps = (failed: readonly string[]): string[] => [
  ...new Set(failed.map((f) => f.split(/[:,]/)[0] ?? f)),
];

export interface SuperviseDeps {
  files: Pick<DailyFiles, 'current' | 'save' | 'log'>;
  /** The run: boots the app, runs the loop. Throws when it cannot even start (Mongo down, a bad .env). */
  run: () => Promise<{ failed: string[]; skipped?: string }>;
  /** Telegram, from the environment, with no database. Absent when the token or the chat id is not set. */
  send?: (text: string) => Promise<void>;
  now: () => Date;
  localDay: (d: Date) => string;
  /** No successful run for longer than this, and the next run says so. */
  gapHours: number;
  /** `--if-due`: do nothing when a run already succeeded today (launchd also starts the job at login). */
  ifDue: boolean;
  pid: number;
  sleep?: (ms: number) => Promise<void>;
  /** Where a notice that could not be sent at all is written (stderr, the launchd log). */
  warn: (line: string) => void;
}

const what = (err: unknown): string =>
  err instanceof Error
    ? `${err.name === 'Error' ? '' : `${err.name}: `}${err.message}`
    : String(err);

export async function superviseDaily(d: SuperviseDeps): Promise<{ code: number; told: string[] }> {
  const told: string[] = [];
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = d.now();
  const today = d.localDay(now);
  let state = d.files.current();

  if (d.ifDue && state.lastOkAt && d.localDay(new Date(state.lastOkAt)) === today) {
    d.files.log(`${now.toISOString()} skipped: a run already succeeded today (${state.lastOkAt})`);
    return { code: 0, told };
  }

  /** Three tries a minute apart: just after wake, the network may not be up yet. False when it never went. */
  const deliver = async (text: string): Promise<boolean> => {
    if (!d.send) {
      d.warn(`NOT SENT (Telegram is not configured in .env): ${text}`);
      return false;
    }
    for (let i = 0; i < 3; i++) {
      try {
        await d.send(text);
        told.push(text);
        return true;
      } catch (err) {
        if (i < 2) await sleep(60_000);
        else d.warn(`NOT SENT (${what(err)}): ${text}`);
      }
    }
    return false;
  };

  // What could not be said last time is said first.
  const undelivered: string[] = [];
  for (const text of state.undelivered) if (!(await deliver(text))) undelivered.push(text);

  // What a single run cannot see about itself.
  const before: string[] = [];
  if (state.lastRun && !state.lastRun.finishedAt)
    before.push(
      `the previous run, started ${state.lastRun.startedAt}, never finished (killed, crashed, or the Mac slept)`,
    );
  if (state.lastOkAt && now.getTime() - new Date(state.lastOkAt).getTime() > d.gapHours * 3_600_000)
    before.push(`no daily run has succeeded since ${state.lastOkAt}`);

  const run: RunRecord = { startedAt: now.toISOString(), pid: d.pid };
  const pollBefore = state.poll;
  // Counted now, cleared by pollCompleted. Before the first count, the last good run is the last poll on record.
  const lastCompletedAt = pollBefore?.lastCompletedAt ?? state.lastOkAt;
  const poll: PollHistory = {
    notCompleted: (pollBefore?.notCompleted ?? 0) + 1,
    ...(lastCompletedAt ? { lastCompletedAt } : {}),
    storedNothing: pollBefore?.storedNothing ?? 0,
  };
  state = { ...state, lastRun: run, undelivered, poll };
  d.files.save(state);

  let failed: string[];
  let skipped: string | undefined;
  try {
    const r = await d.run();
    failed = r.failed;
    skipped = r.skipped;
  } catch (err) {
    failed = [`the run could not start or stopped: ${what(err)}`];
  }
  const end = d.now();
  const ok = failed.length === 0;
  // Read again: the run itself may have recorded a notice in the same file.
  state = {
    ...d.files.current(),
    lastRun: {
      ...run,
      finishedAt: end.toISOString(),
      outcome: skipped ? 'skipped' : ok ? 'ok' : 'failed',
      ...(ok ? {} : { failed }),
    },
    // A run that did nothing (another one held the lock) is not a success: it must not hide a gap.
    ...(ok && !skipped ? { lastOkAt: end.toISOString() } : {}),
  };
  // Another run held the lock: this one says nothing about the poll.
  if (skipped) {
    delete state.poll;
    if (pollBefore) state.poll = pollBefore;
  }
  d.files.save(state);
  d.files.log(
    `${run.startedAt} ${skipped ? `skipped: ${skipped}` : ok ? 'ok' : `FAILED: ${failed.join('; ')}`} (finished ${end.toISOString()})`,
  );

  const problems = [...before, ...failedSteps(failed)];
  // The alarm is a notice of its own: a third failure on a day whose first was already told is still told.
  const alarm = skipped ? undefined : pollAlarm(state.poll, end);
  if (
    alarm ? state.notices.poll !== today : problems.length > 0 && state.notices.failure !== today
  ) {
    const text = `${alarm ? `${alarm} ` : ''}The daily run ${ok ? 'ran, but' : 'FAILED'}: ${problems.join('; ')}. What went wrong: private/daily/runs.log`;
    state = {
      ...state,
      notices: { ...state.notices, failure: today, ...(alarm ? { poll: today } : {}) },
    };
    if (!(await deliver(text)))
      state = { ...state, undelivered: [...state.undelivered, text].slice(-5) };
    d.files.save(state);
  }
  return { code: ok ? 0 : 1, told };
}
