import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { LAUNCHD_BOT_LABEL, LAUNCHD_LABEL, LAUNCHD_WEB_LABEL } from '../src/intake/daily.js';
import { parseLaunchctlPrint, type JobState } from '../src/status/status.js';

/** The three jobs on this Mac, in the order they are shown: the daily run, the bot, the page. */
export const JOBS = [
  { label: LAUNCHD_LABEL, name: 'daily', keepAlive: false },
  { label: LAUNCHD_BOT_LABEL, name: 'bot', keepAlive: true },
  { label: LAUNCHD_WEB_LABEL, name: 'web', keepAlive: true },
] as const;

export const agentsDir = join(homedir(), 'Library', 'LaunchAgents');
export const plistPath = (label: string): string => join(agentsDir, `${label}.plist`);
export const domain = `gui/${String(process.getuid?.() ?? 501)}`;

/** Whether launchctl succeeded, and its output or the error's message: callers print it, they do not stop on it. */
export function launchctl(...args: string[]): { ok: boolean; out: string } {
  try {
    const out = execFileSync('launchctl', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, out };
  } catch (err) {
    return { ok: false, out: err instanceof Error ? err.message : 'failed' };
  }
}

/**
 * Stops a job and waits until launchd has let it go. `bootout` returns before a running process has exited (the bot
 * finishes its poll; launchd kills it after 20 s), and a `bootstrap` of the same label meanwhile fails with
 * "Bootstrap failed: 5: Input/output error". True when it is gone.
 */
export function bootout(label: string, waitMs = 30_000): boolean {
  launchctl('bootout', `${domain}/${label}`);
  const end = Date.now() + waitMs;
  const tick = new Int32Array(new SharedArrayBuffer(4));
  while (launchctl('print', `${domain}/${label}`).ok) {
    if (Date.now() > end) return false;
    Atomics.wait(tick, 0, 0, 250);
  }
  return true;
}

export function jobState(label: string): JobState {
  const r = launchctl('print', `${domain}/${label}`);
  return {
    installed: existsSync(plistPath(label)),
    ...parseLaunchctlPrint(r.ok ? r.out : undefined),
  };
}
