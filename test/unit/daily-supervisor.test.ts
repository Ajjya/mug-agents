import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DailyFiles,
  superviseDaily,
  waitUntilAwake,
  type DailyState,
  type SuperviseDeps,
} from '../../src/intake/daily-supervisor.js';

/**
 * M9: the daily run's failures reach the organiser with NO database. The run is stubbed to fail as a real one does
 * when Mongo is down at 07:00 (`connect ECONNREFUSED 127.0.0.1:27017`, thrown while the app boots).
 */

const MONGO_DOWN = (): Promise<never> =>
  Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:27017'));

function setup(over: Partial<SuperviseDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'daily-'));
  const files = new DailyFiles(dir);
  const sent: string[] = [];
  const warned: string[] = [];
  const clock = { now: new Date('2026-12-18T07:00:00Z') };
  const d: SuperviseDeps = {
    files,
    run: () => Promise.resolve({ failed: [] }),
    send: (t) => {
      sent.push(t);
      return Promise.resolve();
    },
    now: () => clock.now,
    localDay: (x) => x.toISOString().slice(0, 10),
    gapHours: 36,
    ifDue: false,
    pid: 1,
    sleep: () => Promise.resolve(),
    warn: (l) => warned.push(l),
    ...over,
  };
  return { dir, files, sent, warned, clock, d };
}

describe('M9 daily supervisor: Mongo down at 07:00', () => {
  it('records the failure in a file and tells Telegram, with no database at all', async () => {
    const t = setup({ run: MONGO_DOWN });
    const r = await superviseDaily(t.d);
    expect(r.code).toBe(1);
    expect(t.sent).toEqual([
      'The daily run FAILED: the run could not start or stopped. What went wrong: private/daily/runs.log',
    ]);
    const state = JSON.parse(readFileSync(join(t.dir, 'state.json'), 'utf8')) as DailyState;
    expect(state.lastRun?.outcome).toBe('failed');
    expect(state.lastRun?.failed).toEqual([
      'the run could not start or stopped: connect ECONNREFUSED 127.0.0.1:27017',
    ]);
    expect(state.lastOkAt).toBeUndefined();
    expect(readFileSync(join(t.dir, 'runs.log'), 'utf8')).toMatch(
      /FAILED: the run could not start or stopped: connect ECONNREFUSED/,
    );
  });

  it('Telegram hears which steps failed, never the error: that can hold what the record says', async () => {
    const failed = [
      'event decks: Secret title: no kit',
      'mail pass, event abc: bad',
      'mail pass: x',
    ];
    const t = setup({ run: () => Promise.resolve({ failed }) });
    await superviseDaily(t.d);
    expect(t.sent).toEqual([
      'The daily run FAILED: event decks; mail pass. What went wrong: private/daily/runs.log',
    ]);
    expect(readFileSync(join(t.dir, 'runs.log'), 'utf8')).toContain('Secret title: no kit');
  });

  it('tells it once a day, however many runs fail', async () => {
    const t = setup({ run: MONGO_DOWN });
    await superviseDaily(t.d);
    await superviseDaily(t.d);
    expect(t.sent).toHaveLength(1);
    t.clock.now = new Date('2026-12-19T07:00:00Z');
    await superviseDaily(t.d);
    expect(t.sent).toHaveLength(2);
  });

  it('a notice that could not be sent (no network just after wake) is kept and sent by the next run', async () => {
    let up = false;
    const sent: string[] = [];
    const t = setup({
      run: MONGO_DOWN,
      send: (x) => {
        if (!up) return Promise.reject(new Error('fetch failed'));
        sent.push(x);
        return Promise.resolve();
      },
    });
    await superviseDaily(t.d);
    expect(t.warned[0]).toMatch(/^NOT SENT \(fetch failed\)/);
    expect(t.files.current().undelivered).toHaveLength(1);
    up = true;
    t.d.run = () => Promise.resolve({ failed: [] });
    await superviseDaily(t.d);
    expect(sent[0]).toMatch(/could not start/);
    expect(t.files.current().undelivered).toEqual([]);
  });

  it('with no token in .env, the failure is still recorded and written to the log', async () => {
    const t = setup({ run: MONGO_DOWN });
    const { send: _s, ...rest } = t.d;
    await superviseDaily(rest);
    expect(t.warned[0]).toMatch(/^NOT SENT \(Telegram is not configured in \.env\)/);
    expect(t.files.current().lastRun?.outcome).toBe('failed');
  });
});

describe('the inbox poll that stops completing', () => {
  const LOUD = /^MAIL IS NOT BEING READ: the inbox poll has not completed in (\d+) runs running/;
  /** One run a day; each tells what a real run does: it records its poll the moment that completes. */
  function days(first: string) {
    const t = setup();
    t.clock.now = new Date(`${first}T07:00:00Z`);
    const run = async (r: SuperviseDeps['run'], hours = 24): Promise<string[]> => {
      const before = t.sent.length;
      t.d.run = r;
      await superviseDaily(t.d);
      t.clock.now = new Date(t.clock.now.getTime() + hours * 3_600_000);
      return t.sent.slice(before);
    };
    const polled = (stored: number) => () => {
      new DailyFiles(t.dir).pollCompleted(stored, t.clock.now); // its own DailyFiles, as in the real run
      return Promise.resolve({ failed: [] });
    };
    return { ...t, run, polled };
  }
  const DEAD = () =>
    Promise.resolve({ failed: ['inbox poll: GmailTransportError: LIST failed: Socket timeout'] });

  it('dead since 27 November: told plainly twice, then loudly every day, until a poll completes', async () => {
    const t = days('2026-11-26');
    expect(await t.run(t.polled(3))).toEqual([]);
    for (let day = 1; day <= 21; day++) {
      const [text, ...more] = await t.run(DEAD);
      expect(more).toEqual([]); // one message a day
      expect(text).toContain('inbox poll');
      expect(text).not.toContain('Socket timeout');
      if (day < 3) expect(text).toMatch(/^The daily run FAILED/);
      else expect(LOUD.exec(text ?? '')?.[1]).toBe(String(day));
    }
    expect(t.sent.at(-1)).toContain('(last completed: 2026-11-26, 21 days ago)');
    await t.run(t.polled(9)); // tells the gap (no success for 36 hours), no longer the alarm
    expect(t.sent.at(-1)).not.toMatch(LOUD);
    expect(t.files.current().poll).toMatchObject({ notCompleted: 0, storedNothing: 0 });
    expect(await t.run(t.polled(0))).toEqual([]);
  });

  it('the third failure of ONE day is still told, though the first was; the fourth is not', async () => {
    const t = days('2026-12-24');
    expect(await t.run(DEAD, 1)).toHaveLength(1);
    expect(await t.run(DEAD, 1)).toHaveLength(0);
    expect((await t.run(DEAD, 1))[0]).toMatch(LOUD);
    expect(await t.run(DEAD, 1)).toHaveLength(0);
  });

  it('counts runs that never reached the poll, and one killed before it could say anything', async () => {
    const t = days('2026-12-20');
    await t.run(t.polled(1));
    await t.run(MONGO_DOWN);
    // Killed: only what was written at the start is left.
    const killed = t.files.current();
    t.files.save({
      ...killed,
      lastRun: { startedAt: t.clock.now.toISOString(), pid: 2 },
      poll: { ...killed.poll, notCompleted: 2, storedNothing: 0 },
    });
    expect((await t.run(MONGO_DOWN))[0]).toMatch(LOUD);
  });

  it('a run whose poll completed and then failed elsewhere is not a mail alarm', async () => {
    const t = days('2026-12-20');
    for (let i = 0; i < 4; i++) {
      const [text] = await t.run(async () => {
        await t.polled(0)();
        return { failed: ['mail pass: Error: no model'] };
      });
      expect(text).toMatch(/^The daily run FAILED: .*mail pass/);
    }
    expect(t.files.current().poll).toMatchObject({ notCompleted: 0, storedNothing: 4 });
  });

  it('five quiet days, as 19 to 23 December, raise nothing; a skipped run counts as neither', async () => {
    const t = days('2026-12-19');
    for (let i = 0; i < 5; i++) expect(await t.run(t.polled(0))).toEqual([]);
    const before = t.files.current().poll;
    await t.run(() => Promise.resolve({ failed: [], skipped: 'another daily run held the lock' }));
    expect(t.files.current().poll).toEqual(before);
  });

  it('what the run writes to the state file survives the supervisor', async () => {
    const t = days('2026-12-19');
    await t.run(() => {
      new DailyFiles(t.dir).set('stale', '2026-12-19');
      return Promise.resolve({ failed: [] });
    });
    expect(new DailyFiles(t.dir).get('stale')).toBe('2026-12-19');
  });
});

describe('M9 daily supervisor: what one run cannot see about itself', () => {
  it('a previous run that never finished is told', async () => {
    const t = setup();
    t.files.save({
      lastRun: { startedAt: '2026-12-17T07:00:00.000Z', pid: 9 },
      notices: {},
      undelivered: [],
    });
    await superviseDaily(t.d);
    expect(t.sent[0]).toMatch(
      /^The daily run ran, but: the previous run, started 2026-12-17T07:00:00.000Z, never finished/,
    );
  });

  it('no success for more than 36 hours (the Mac was off, launchd not loaded) is told', async () => {
    const t = setup();
    t.files.save({ lastOkAt: '2026-12-15T07:00:00.000Z', notices: {}, undelivered: [] });
    await superviseDaily(t.d);
    expect(t.sent[0]).toMatch(/no daily run has succeeded since 2026-12-15T07:00:00.000Z/);
    expect(t.files.current().lastOkAt).toBe('2026-12-18T07:00:00.000Z');
  });

  it('a success is silent', async () => {
    const t = setup();
    expect((await superviseDaily(t.d)).code).toBe(0);
    expect(t.sent).toEqual([]);
  });

  it('--if-due: a start at login does nothing when today already succeeded, and runs when it did not', async () => {
    let runs = 0;
    const t = setup({
      ifDue: true,
      run: () => {
        runs++;
        return Promise.resolve({ failed: [] });
      },
    });
    await superviseDaily(t.d);
    t.clock.now = new Date('2026-12-18T09:30:00Z');
    await superviseDaily(t.d);
    expect(runs).toBe(1);
    t.clock.now = new Date('2026-12-19T12:00:00Z');
    await superviseDaily(t.d);
    expect(runs).toBe(2);
  });

  it('a run that found another holding the lock is not counted as a success', async () => {
    const t = setup({
      run: () => Promise.resolve({ failed: [], skipped: 'another daily run held the lock' }),
    });
    await superviseDaily(t.d);
    expect(t.files.current().lastRun?.outcome).toBe('skipped');
    expect(t.files.current().lastOkAt).toBeUndefined();
  });
});

describe('waitUntilAwake: a scheduled run does not start in a background wake', () => {
  /** A clock where each tick takes as long as listed (a long one is a sleep), then 5 s each. */
  async function waited(ticks: number[]): Promise<number> {
    let t = 0;
    const left = [...ticks];
    await waitUntilAwake({
      now: () => t,
      sleep: (ms) => {
        t += left.shift() ?? ms;
        return Promise.resolve();
      },
      steadyMs: 60_000,
    });
    return t;
  }

  it('an awake Mac: a minute', async () => {
    expect(await waited([])).toBe(60_000);
  });

  it('20 Dec: seconds awake between sleeps do not add up; the minute starts after the last sleep', async () => {
    const sleeps = [1_047_000, 1_071_000, 5_000, 5_000, 913_000];
    expect(await waited(sleeps)).toBe(sleeps.reduce((a, b) => a + b) + 60_000);
  });
});
