import { POLL_ALARM_RUNS, type DailyState } from '../intake/daily-supervisor.js';
import { utcToLocal } from '../events/local-time.js';
import { MONTHS } from '../intake/daily.js';

/**
 * `npm run status`: the pure parts. What is up and what is not, one line each, no detail: the commands that give the
 * detail are named in docs/daily.md and docs/intake.md (npm run telegram -- relay status, private/daily/).
 */

export type Mark = 'ok' | 'bad' | 'off';

export interface Line {
  name: string;
  mark: Mark;
  text: string;
}

/** What `launchctl print gui/<uid>/<label>` says about a job, or that it is not loaded. */
export interface JobState {
  installed: boolean;
  loaded: boolean;
  running: boolean;
  pid?: number;
  /** The last exit code, when the job has exited at least once. */
  lastExit?: number;
}

export function parseLaunchctlPrint(out: string | undefined): Omit<JobState, 'installed'> {
  if (!out || !/\bstate = /.test(out)) return { loaded: false, running: false };
  const pid = /\bpid = (\d+)/.exec(out)?.[1];
  const exit = /\blast exit code = (-?\d+)/.exec(out)?.[1];
  return {
    loaded: true,
    running: /\bstate = running\b/.test(out),
    ...(pid ? { pid: Number(pid) } : {}),
    ...(exit !== undefined ? { lastExit: Number(exit) } : {}),
  };
}

/** "today 07:00", "yesterday 07:00", "14 Dec 07:00", in the event time zone. */
export function when(iso: string, now: Date, tz: string): string {
  const t = utcToLocal(iso, tz);
  const today = utcToLocal(now.toISOString(), tz).day;
  const yesterday = utcToLocal(new Date(now.getTime() - 86_400_000).toISOString(), tz).day;
  const [, m, d] = t.day.split('-');
  const day =
    t.day === today
      ? 'today'
      : t.day === yesterday
        ? 'yesterday'
        : `${String(Number(d))} ${MONTHS[Number(m) - 1] ?? m ?? ''}`;
  return `${day} ${t.time}`;
}

/** A bot or a page running on this Mac, whoever started it. */
export interface Proc {
  kind: 'bot' | 'web';
  pid: number;
  /** ISO. Unknown when only launchd names the process. */
  startedAt?: string;
  /** As in its command line: relative to the folder it was started in, or absolute. */
  script: string;
}

/**
 * The bots and pages in `LC_ALL=C ps -axo pid=,lstart=,command=`. Only node itself counts, not the npm or shell line
 * that wraps it, and only the bot proper: `telegram.js relay status` is a command that ends by itself.
 */
export function parsePs(out: string): Proc[] {
  return out.split('\n').flatMap((row): Proc[] => {
    const [, pid, started, command] =
      /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(row) ?? [];
    const [, script, args] =
      /^(?:\S*\/)?node\s+(?:-\S+\s+)*(\S+)\s*(.*)$/.exec(command ?? '') ?? [];
    if (!pid || !started || !script) return [];
    // npm start runs dist/main.js; the launchd job, dist-scripts/src/main.js.
    const kind = /(^|\/)dist-scripts\/scripts\/telegram\.js$/.test(script)
      ? args
        ? undefined
        : 'bot'
      : /(^|\/)dist(-scripts\/src)?\/main(\.js)?$/.test(script)
        ? 'web'
        : undefined;
    return kind
      ? [{ kind, pid: Number(pid), startedAt: new Date(started).toISOString(), script }]
      : [];
  });
}

/**
 * Whose the running processes are: launchd's own (its pid is the job's), or started outside it. More than one is a
 * fault: two bots both take updates. `undefined` when none runs.
 */
export function whose(
  procs: readonly Proc[],
  job: JobState | undefined,
  now: Date,
  tz: string,
): { mark: Mark; text: string } | undefined {
  const jobPid = job?.running ? job.pid : undefined;
  const all: Pick<Proc, 'pid' | 'startedAt'>[] =
    jobPid !== undefined && !procs.some((p) => p.pid === jobPid)
      ? [{ pid: jobPid }, ...procs]
      : [...procs].sort((a, b) => Number(b.pid === jobPid) - Number(a.pid === jobPid));
  if (all.length === 0) return undefined;
  const text = all.map((p) => {
    const by = p.pid === jobPid ? 'started by launchd' : 'started outside launchd';
    return `${by} (pid ${String(p.pid)}${p.startedAt ? `, ${when(p.startedAt, now, tz)}` : ''})`;
  });
  return all.length === 1
    ? { mark: 'ok', text: text.join('') }
    : { mark: 'bad', text: `${String(all.length)} at once: ${text.join(' · ')}` };
}

/** A job's word: running, loaded, not installed, or failing to stay up. */
export function jobWord(j: JobState, keepAlive: boolean): { mark: Mark; text: string } {
  if (!j.installed) return { mark: 'bad', text: 'not installed' };
  if (!j.loaded) return { mark: 'bad', text: 'installed, not loaded' };
  if (!keepAlive) return { mark: 'ok', text: 'loaded' };
  if (j.running) return { mark: 'ok', text: 'running' };
  return {
    mark: 'bad',
    text: `not running${j.lastExit !== undefined ? ` (last exit ${String(j.lastExit)})` : ''}`,
  };
}

/** The daily run, from private/daily/state.json (no database needed). */
export function dailyLine(
  s: DailyState | undefined,
  now: Date,
  tz: string,
  gapHours = 36,
): { mark: Mark; text: string } {
  const r = s?.lastRun;
  if (!r) return { mark: 'bad', text: 'no run recorded (private/daily/state.json)' };
  const at = when(r.startedAt, now, tz);
  if (!r.finishedAt)
    return now.getTime() - new Date(r.startedAt).getTime() < 2 * 3_600_000
      ? { mark: 'ok', text: `running since ${at}` }
      : { mark: 'bad', text: `started ${at} and never finished` };
  const gap =
    !s.lastOkAt || now.getTime() - new Date(s.lastOkAt).getTime() > gapHours * 3_600_000
      ? `; no success since ${s.lastOkAt ? when(s.lastOkAt, now, tz) : 'ever'}`
      : '';
  const unread = s.poll?.notCompleted ?? 0;
  const alarm =
    unread >= POLL_ALARM_RUNS ? `; MAIL NOT READ in ${String(unread)} runs running` : '';
  if (r.outcome === 'failed') {
    const first = (r.failed?.[0] ?? '').split(':')[0] ?? '';
    return {
      mark: 'bad',
      text: `last ran ${at}: FAILED${first ? ` (${first})` : ''}${alarm}${gap}`,
    };
  }
  return {
    mark: gap || alarm ? 'bad' : 'ok',
    text: `last ran ${at}, ${r.outcome === 'skipped' ? 'skipped (another run held the lock)' : 'ok'}${alarm}${gap}`,
  };
}

/** One screen: a mark, a name, a few words. */
export function render(lines: readonly Line[]): string {
  const sign = { ok: '✓', bad: '✗', off: '–' } as const;
  const width = Math.max(...lines.map((l) => l.name.length));
  const bad = lines.filter((l) => l.mark === 'bad').map((l) => l.name);
  return [
    ...lines.map((l) => `${sign[l.mark]} ${l.name.padEnd(width)}  ${l.text}`),
    '',
    bad.length === 0 ? 'All up.' : `Not right: ${bad.join(', ')}.`,
  ].join('\n');
}
