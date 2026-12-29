import { describe, expect, it } from 'vitest';
import {
  dailyLine,
  jobWord,
  parseLaunchctlPrint,
  parsePs,
  render,
  when,
  whose,
} from '../../src/status/status.js';

const TZ = 'Europe/Lisbon';
const now = new Date('2026-12-17T10:00:00Z');

describe('npm run status', () => {
  it('reads launchctl print: running with a pid, exited with a code, not loaded', () => {
    expect(parseLaunchctlPrint('\tstate = running\n\tpid = 4242\n\tlast exit code = 0\n')).toEqual({
      loaded: true,
      running: true,
      pid: 4242,
      lastExit: 0,
    });
    expect(parseLaunchctlPrint('\tstate = not running\n\tlast exit code = 1\n')).toEqual({
      loaded: true,
      running: false,
      lastExit: 1,
    });
    expect(parseLaunchctlPrint(undefined)).toEqual({ loaded: false, running: false });
  });

  it('a kept-alive job that is loaded but not running is a fault; the daily job only needs loading', () => {
    const loaded = { installed: true, loaded: true, running: false, lastExit: 1 };
    expect(jobWord(loaded, true)).toEqual({ mark: 'bad', text: 'not running (last exit 1)' });
    expect(jobWord(loaded, false)).toEqual({ mark: 'ok', text: 'loaded' });
    expect(jobWord({ installed: false, loaded: false, running: false }, true).mark).toBe('bad');
  });

  it('finds the bots and pages in ps: node itself, not its wrappers, other scripts or bot subcommands', () => {
    const at = 'Thu Dec 17 09:30:46 2026';
    const found = parsePs(
      [
        `  812 ${at}     /opt/node/bin/node --env-file-if-exists=.env /r/dist-scripts/scripts/telegram.js`,
        ` 813 ${at}     node dist/main.js`,
        ` 814 ${at}     node --env-file-if-exists=.env /r/dist-scripts/src/main.js`,
        ` 815 ${at}     sh -c node --env-file-if-exists=.env dist-scripts/scripts/telegram.js`,
        ` 816 ${at}     node dist-scripts/scripts/telegram.js relay status`,
        ` 817 ${at}     node dist-scripts/scripts/status.js`,
        ` 818 ${at}     vim dist-scripts/scripts/telegram.js`,
      ].join('\n'),
    );
    expect(found.map((p) => [p.pid, p.kind])).toEqual([
      [812, 'bot'],
      [813, 'web'],
      [814, 'web'],
    ]);
    expect(found[0]?.startedAt).toBe(new Date(2026, 11, 17, 9, 30, 46).toISOString());
  });

  it('says whose a process is, and never hides one started beside the launchd job', () => {
    const job = { installed: true, loaded: true, running: true, pid: 812 };
    const none = { installed: false, loaded: false, running: false };
    const proc = (pid: number, startedAt: string) =>
      ({ kind: 'bot', pid, startedAt, script: 's' }) as const;
    const own = proc(812, '2026-12-17T07:00:00Z');
    const stray = proc(700, '2026-12-16T07:00:00Z');
    expect(whose([own], job, now, TZ)).toEqual({
      mark: 'ok',
      text: 'started by launchd (pid 812, today 07:00)',
    });
    expect(whose([stray], none, now, TZ)).toEqual({
      mark: 'ok',
      text: 'started outside launchd (pid 700, yesterday 07:00)',
    });
    expect(whose([stray, own], job, now, TZ)).toEqual({
      mark: 'bad',
      text: '2 at once: started by launchd (pid 812, today 07:00) · started outside launchd (pid 700, yesterday 07:00)',
    });
    expect(whose([], job, now, TZ)?.text).toBe('started by launchd (pid 812)');
    expect(whose([], none, now, TZ)).toBeUndefined();
  });

  it('says when, in local time', () => {
    expect(when('2026-12-17T07:00:00Z', now, TZ)).toBe('today 07:00');
    expect(when('2026-12-16T07:00:00Z', now, TZ)).toBe('yesterday 07:00');
    expect(when('2026-12-14T07:00:00Z', now, TZ)).toBe('14 Dec 07:00');
  });

  it('the daily run: ok, failed with its step, never finished, or no success for too long', () => {
    const base = { notices: {}, undelivered: [] };
    const run = { startedAt: '2026-12-17T07:00:00Z', finishedAt: '2026-12-17T07:03:00Z', pid: 1 };
    expect(
      dailyLine({ ...base, lastRun: { ...run, outcome: 'ok' }, lastOkAt: run.finishedAt }, now, TZ),
    ).toEqual({ mark: 'ok', text: 'last ran today 07:00, ok' });
    expect(
      dailyLine(
        {
          ...base,
          lastRun: { ...run, outcome: 'failed', failed: ['inbox poll: AuthError: bad login'] },
          lastOkAt: '2026-12-16T07:03:00Z',
        },
        now,
        TZ,
      ),
    ).toEqual({ mark: 'bad', text: 'last ran today 07:00: FAILED (inbox poll)' });
    expect(
      dailyLine({ ...base, lastRun: { startedAt: '2026-12-16T07:00:00Z', pid: 1 } }, now, TZ).text,
    ).toBe('started yesterday 07:00 and never finished');
    expect(
      dailyLine(
        { ...base, lastRun: { ...run, outcome: 'ok' }, lastOkAt: '2026-12-14T07:00:00Z' },
        now,
        TZ,
      ),
    ).toEqual({ mark: 'bad', text: 'last ran today 07:00, ok; no success since 14 Dec 07:00' });
    const failing = (notCompleted: number) =>
      dailyLine(
        {
          ...base,
          lastRun: { ...run, outcome: 'failed', failed: ['inbox poll: x'] },
          lastOkAt: '2026-12-16T07:03:00Z',
          poll: { notCompleted, storedNothing: 0 },
        },
        now,
        TZ,
      ).text;
    expect(failing(2)).not.toContain('NOT READ');
    expect(failing(3)).toBe(
      'last ran today 07:00: FAILED (inbox poll); MAIL NOT READ in 3 runs running',
    );
    expect(dailyLine(undefined, now, TZ).mark).toBe('bad');
  });

  it('one screen: a mark per line, and what is not right at the end', () => {
    const out = render([
      { name: 'MongoDB', mark: 'ok', text: 'up' },
      { name: 'The page', mark: 'bad', text: 'not answering' },
      { name: 'Relay', mark: 'off', text: 'not configured' },
    ]);
    expect(out).toBe(
      '✓ MongoDB   up\n✗ The page  not answering\n– Relay     not configured\n\nNot right: The page.',
    );
  });
});
