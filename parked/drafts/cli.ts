import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError } from '../../src/config/env.schema.js';
import type { Message } from '../../src/domain/message.schema.js';
import { DraftsModule } from './drafts.module.js';
import { NotGitIgnoredError, assertGitIgnored } from '../../src/privacy/git-ignored.js';
import { WouldOverwriteError, assertNotOverwriting } from '../../src/privacy/no-overwrite.js';
import {
  DraftNotFoundError,
  DraftsService,
  NotEligibleError,
  type PushOutcome,
  type StatusRow,
} from './drafts.service.js';
import {
  INBOUND_MESSAGES_REPOSITORY,
  type InboundMessagesRepository,
} from '../../src/inbox/repositories.js';
import {
  SPEAKERS_REPOSITORY,
  type SpeakersRepository,
} from '../../src/repositories/speakers.repository.js';
import { runCli } from '../../scripts/cli.js';

/** Real headers: written only where git ignores them (checked before writing, never assumed). */
const REPLY_SOURCES = 'private/drafts/reply-sources.json';

const USAGE = `Usage: npm run drafts -- <command> [options]

  pending                       eligible messages not yet in Gmail, then the ones that are NOT
                                eligible and why (a speaker with no email address shows up here)
  show <messageId>              the exact MIME a push would append for that message
  push [--limit n] [--write]    put eligible messages into Gmail as DRAFTS. A dry run (prints the
                                MIME, writes nothing) unless --write. --dry-run says so explicitly
  status                        every message pushed to Gmail, against the Drafts folder (read-only):
                                in Gmail, superseded (delete the stale draft yourself), or missing

  export-reply-sources          write the HEADERS (no bodies) of a few real stored inbound messages to
                                \${REPLY_SOURCES}: the reply-threading test reads them. Refused, and
                                nothing written, unless git ignores that path (--allow-unignored overrides).
                                An existing file is not replaced without --overwrite

Nothing here can send. The only write to Gmail is an APPEND to the Drafts folder: you open the
draft in Gmail, read it and send it yourself, then record it (npm run speakers -- sent <id>).
A pushed message is never pushed again, and nothing in Gmail is ever deleted or replaced.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    limit: { type: 'string' },
    write: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    'allow-unignored': { type: 'boolean' },
    overwrite: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});
const [command, target] = positionals;

function usage(): number {
  console.error(USAGE);
  return 2;
}

const label = (m: Message, names: Map<string, string>): string =>
  `${m._id}  ${m.kind} r${String(m.round)}  ${m.status.padEnd(8)}  ${names.get(m.speakerId) ?? m.speakerId}`;

async function speakerNames(
  speakers: SpeakersRepository,
  messages: readonly Message[],
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const id of new Set(messages.map((m) => m.speakerId))) {
    names.set(id, (await speakers.findById(id))?.name ?? '(unknown speaker)');
  }
  return names;
}

function outcomeLine(o: PushOutcome): string {
  switch (o.result) {
    case 'would_append':
      return `${o.messageId}  would be appended (dry run: nothing written)`;
    case 'appended':
      return `${o.messageId}  appended to Gmail Drafts${o.uid !== undefined ? ` (UID ${String(o.uid)})` : ''}`;
    case 'found_in_gmail':
      return `${o.messageId}  an earlier push had appended it: found in Gmail (UID ${String(o.uid)}), recorded, nothing appended`;
    case 'lost_race':
      return `${o.messageId}  another push claimed it first: nothing appended here`;
    case 'message_id_taken':
      return `${o.messageId}  NOT appended: its Message-ID ${o.rfcMessageId} is already held by ANOTHER message (not a race: that message was given it by hand or by a bug). Find it with: db.messages.find({ rfcMessageIdGenerated: '${o.rfcMessageId}' })`;
    case 'claimed_elsewhere':
      return `${o.messageId}  claimed at ${o.claimedAt} and not confirmed yet (another push may be running): left alone`;
    case 'recipient_refused':
      return `${o.messageId}  NOT put in Gmail: recipient ${o.address} refused (${o.why})${o.taskId ? `; task ${o.taskId} says so` : '; a --write run leaves a task'}`;
    case 'failed':
      return `${o.messageId}  FAILED: ${o.error}`;
  }
}

function statusLine(r: StatusRow, names: Map<string, string>): string {
  const head = label(r.message, names);
  const g = r.gmail;
  if (!r.confirmed && g.state === 'missing') {
    return `${head}\n    claimed, never confirmed, not in Gmail: the next "push --write" appends it under the same Message-ID`;
  }
  if (!r.current) {
    return g.state === 'missing'
      ? `${head}\n    no longer current (${r.message.status}); not in Gmail`
      : `${head}\n    SUPERSEDED: the message is ${r.message.status}, but its draft is still in Gmail (UID ${String(g.uid)}). Delete that draft yourself`;
  }
  switch (g.state) {
    case 'present':
      return `${head}\n    current, in Gmail Drafts (UID ${String(g.uid)})`;
    case 'replaced':
      return `${head}\n    current, in Gmail Drafts under a new UID ${String(g.uid)} (edited in Gmail)`;
    case 'missing':
      return `${head}\n    MISSING from Gmail Drafts: deleted, or sent from Gmail. It will not be appended again. If you sent it: npm run speakers -- sent ${r.message._id}`;
  }
}

runCli(
  async (app) => {
    if (values.help || !command) return usage();
    const drafts = app.get(DraftsService, { strict: false });
    const speakers = app.get<SpeakersRepository>(SPEAKERS_REPOSITORY, { strict: false });
    try {
      switch (command) {
        case 'pending': {
          const r = await drafts.pending();
          const names = await speakerNames(speakers, [
            ...r.eligible,
            ...r.notEligible.map((n) => n.message),
          ]);
          console.log(`Eligible, not yet in Gmail: ${String(r.eligible.length)}`);
          for (const m of r.eligible) console.log(`  ${label(m, names)}`);
          console.log(`\nNot eligible: ${String(r.notEligible.length)}`);
          for (const n of r.notEligible)
            console.log(`  ${label(n.message, names)}\n      ${n.why}`);
          return 0;
        }
        case 'show': {
          if (!target) return usage();
          const p = await drafts.show(target);
          console.error(
            p.replyTo
              ? `Reply to inbound message ${p.replyTo._id}: threads under its Message-ID.`
              : 'A message of our own: no In-Reply-To, no References.',
          );
          process.stdout.write(p.mime);
          return 0;
        }
        case 'push': {
          if (values.write && values['dry-run']) {
            console.error('--write and --dry-run together: pick one');
            return 2;
          }
          const limit = values.limit === undefined ? undefined : Number(values.limit);
          if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
            console.error('--limit must be a whole number >= 1');
            return 2;
          }
          const write = values.write === true;
          const r = await drafts.push({ write, ...(limit !== undefined ? { limit } : {}) });
          if (r.outcomes.length === 0) {
            console.log(
              'Nothing to push: no eligible message is waiting (npm run drafts -- pending says why).',
            );
          }
          for (const o of r.outcomes) {
            if (o.result === 'would_append') {
              console.log(`----- ${o.messageId} (dry run: nothing written) -----`);
              process.stdout.write(o.prepared.mime);
              console.log(`----- end ${o.messageId} -----`);
            } else console.log(outcomeLine(o));
          }
          if (r.remaining > 0)
            console.log(`${String(r.remaining)} more eligible, not handled this run.`);
          if (!write && r.outcomes.length > 0)
            console.log('Dry run: nothing was written. Add --write to append.');
          return r.outcomes.some((o) => o.result === 'failed') ? 1 : 0;
        }
        case 'export-reply-sources': {
          // Before anything is read: real headers go only where git ignores them.
          assertGitIgnored(
            REPLY_SOURCES,
            values['allow-unignored'] ? { allowUnignored: true } : {},
          );
          assertNotOverwriting(REPLY_SOURCES, { overwrite: values.overwrite === true });
          const inbound = app.get<InboundMessagesRepository>(INBOUND_MESSAGES_REPOSITORY, {
            strict: false,
          });
          const recent = (await inbound.findRecent(500)).filter((m) => m.rfcMessageId);
          // A few of each shape threading must handle: a Reply-To, a long References chain, a `Re:` subject.
          const pick = [
            ...recent.filter((m) => (m.replyTo ?? []).length > 0).slice(0, 2),
            ...recent.filter((m) => (m.references ?? []).length > 2).slice(0, 2),
            ...recent.filter((m) => /^\s*re\s*:/i.test(m.subject)).slice(0, 2),
            ...recent.filter((m) => !/^\s*re\s*:/i.test(m.subject)).slice(0, 2),
          ];
          const unique = [...new Map(pick.map((m) => [m._id, m])).values()];
          const headers = unique.map((m) => ({
            _id: m._id,
            rfcMessageId: m.rfcMessageId,
            references: m.references,
            subject: m.subject,
            from: m.from,
            replyTo: m.replyTo,
            receivedAt: m.receivedAt,
          }));
          mkdirSync(dirname(REPLY_SOURCES), { recursive: true });
          writeFileSync(REPLY_SOURCES, `${JSON.stringify(headers, null, 2)}\n`);
          console.log(`${String(headers.length)} messages' headers written to ${REPLY_SOURCES}.`);
          return 0;
        }
        case 'status': {
          const rows = await drafts.status();
          if (rows.length === 0) {
            console.log('No message has been pushed to Gmail.');
            return 0;
          }
          const names = await speakerNames(
            speakers,
            rows.map((r) => r.message),
          );
          for (const r of rows) console.log(statusLine(r, names));
          return 0;
        }
      }
      return usage();
    } finally {
      await drafts.close();
    }
  },
  (err) => {
    if (
      err instanceof DraftNotFoundError ||
      err instanceof NotEligibleError ||
      err instanceof NotGitIgnoredError ||
      err instanceof WouldOverwriteError ||
      err instanceof ConfigError
    ) {
      console.error(err.message);
      return 2;
    }
    return undefined;
  },
  [DraftsModule],
);
