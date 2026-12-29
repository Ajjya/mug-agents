import { parseArgs } from 'node:util';
import { ConfigError } from '../src/config/env.schema.js';
import {
  formatApplyEvents,
  formatExtractReport,
  formatTaskDetail,
  formatTaskRow,
} from '../src/tasks/format.js';
import { TasksModule } from '../src/tasks/tasks.module.js';
import { TasksService } from '../src/tasks/tasks.service.js';
import { runCli } from './cli.js';

const USAGE = `Usage: npm run tasks -- <command> [options]

  list [--open] [--event <id>] [--due-before <YYYY-MM-DD>]
                                every task (from mail, the inbox, the planner, the Speakers agent),
                                by due date, undated last; "asked N times" where more than once
  show <id>                     the task, its due date and where it came from, every message that asked
  done <id>                     you did it
  dismiss <id> --reason "..."   it is not yours to do, or no longer applies (cancelled, with your reason)
  extract [--since <YYYY-MM-DD>] [--limit n] [--write]
                                pull tasks out of stored mail that triage says needs action. A dry run
                                (calls the model, writes nothing) unless --write. --since: only mail
                                received from that day on; older mail stays unextracted for later
  apply-events [--write]        after "inbox relink" has linked mail to events: fold open tasks of the same kind
                                about the same event into one (the others cancelled, "merged into <id>"), and
                                date undated ones whose deadline words count from the event ("within 7 days of
                                the event"). A dry run unless --write. No model. A closed task is never merged

The list is only as current as what you tell it: nothing reads your replies, so it cannot know
a task is done until you say so (done) or that it is not one (dismiss). Nothing here does a task.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    open: { type: 'boolean' },
    event: { type: 'string' },
    'due-before': { type: 'string' },
    reason: { type: 'string' },
    limit: { type: 'string' },
    since: { type: 'string' },
    write: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});
const [command, target] = positionals;

function usage(): number {
  console.error(USAGE);
  return 2;
}

runCli(
  async (app, config) => {
    if (values.help || !command) return usage();
    const tasks = app.get(TasksService, { strict: false });
    const tz = config.EVENT_TIME_ZONE;
    switch (command) {
      case 'apply-events': {
        const r = await tasks.applyEvents({ write: values.write === true });
        for (const line of formatApplyEvents(r)) console.log(line);
        return 0;
      }
      case 'list': {
        const before = values['due-before'];
        if (before !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(before)) {
          console.error('--due-before takes a date, YYYY-MM-DD');
          return 2;
        }
        const rows = await tasks.list({
          ...(values.open ? { open: true } : {}),
          ...(values.event ? { eventId: values.event } : {}),
          ...(before ? { dueBefore: `${before}T00:00:00.000Z` } : {}),
        });
        for (const t of rows) console.log(formatTaskRow(t, tz));
        console.log(`${String(rows.length)} task(s).`);
        return 0;
      }
      case 'show': {
        if (!target) return usage();
        const r = await tasks.show(target);
        if (!r) {
          console.error(`No task ${target}.`);
          return 2;
        }
        console.log(formatTaskDetail(r.task, r.asked, tz));
        return 0;
      }
      case 'done': {
        if (!target) return usage();
        const t = await tasks.done(target);
        if (!t) {
          console.error(`No task ${target}.`);
          return 2;
        }
        console.log(`Done: ${t.title}`);
        return 0;
      }
      case 'dismiss': {
        if (!target) return usage();
        const reason = values.reason?.trim();
        if (!reason) {
          console.error('dismiss needs --reason "...": a task is never closed without one');
          return 2;
        }
        const t = await tasks.dismiss(target, reason);
        if (!t) {
          console.error(`No task ${target}.`);
          return 2;
        }
        console.log(`Dismissed (${reason}): ${t.title}`);
        return 0;
      }
      case 'extract': {
        const limit = values.limit === undefined ? undefined : Number(values.limit);
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
          console.error('--limit must be a whole number >= 1');
          return 2;
        }
        const since = values.since;
        if (since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
          console.error('--since takes a date, YYYY-MM-DD');
          return 2;
        }
        const r = await tasks.extract({
          write: values.write === true,
          ...(since !== undefined ? { since: `${since}T00:00:00.000Z` } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        console.log(formatExtractReport(r));
        return r.failed.length > 0 ? 1 : 0;
      }
    }
    return usage();
  },
  (err) => {
    if (err instanceof ConfigError) {
      console.error(err.message);
      return 2;
    }
    return undefined;
  },
  [TasksModule],
);
