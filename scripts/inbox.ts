import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { userInfo } from 'node:os';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { ConfigError } from '../src/config/env.schema.js';
import { GmailTransportError } from '../src/inbox/gmail.errors.js';
import { CONTACT_ROLES, TRIAGE_INTENTS } from '../src/domain/inbox.schema.js';
import {
  GoldenNotVerifiedError,
  checkGolden,
  formatGoldenCheck,
  formatSenderRefresh,
  migrateGoldenActionRequired,
  exportGolden,
} from '../src/inbox/golden.js';
import { NotGitIgnoredError, assertGitIgnored } from '../src/privacy/git-ignored.js';
import { WouldOverwriteError, assertNotOverwriting } from '../src/privacy/no-overwrite.js';
import { formatRolelessSenders } from '../src/inbox/role-proposals.js';
import { senderStalenessLines } from '../src/inbox/golden-sources.js';
import { renderValidation, validateRules } from '../src/inbox/rule-validation.js';
import {
  DEFAULT_ROLES_EXPORT,
  RolesFileSchema,
  formatRoleImport,
} from '../src/inbox/roles-file.js';
import {
  formatRelink,
  formatPollReport,
  formatTaskReconciliation,
  formatTriageRouting,
} from '../src/inbox/format.js';
import type { GmailClient } from '../src/inbox/gmail.transport.js';
import { ContactRoles } from '../src/inbox/contact-roles.js';
import { BodyRepairs } from '../src/inbox/body-repairs.js';
import {
  buildGmailClient,
  GMAIL_CLIENT,
  INBOX_CONFIG,
  InboxModule,
  TRIAGER,
} from '../src/inbox/inbox.module.js';
import {
  compareTransports,
  comparisonFailed,
  formatComparison,
} from '../src/inbox/compare-transports.js';
import { RECEIVED_FALLBACK } from '../src/inbox/gmail-api.client.js';
import { ImapGmailClient } from '../src/inbox/imap.client.js';
import { requireImapCredentials, type InboxConfig } from '../src/inbox/inbox.config.js';
import {
  InboxInputError,
  InboxLabelMissingError,
  InboxService,
} from '../src/inbox/inbox.service.js';
import {
  CONTACTS_REPOSITORY,
  EXCLUDED_THREADS_REPOSITORY,
  INBOUND_MESSAGES_REPOSITORY,
  type ContactsRepository,
  type ExcludedThreadsRepository,
  type InboundMessagesRepository,
} from '../src/inbox/repositories.js';
import type { Triager } from '../src/inbox/triage.js';
import { ProviderUnavailableError } from '../src/llm/errors.js';
import {
  ORGANISATIONS_REPOSITORY,
  type OrganisationsRepository,
} from '../src/repositories/organisations.repository.js';
import {
  SPEAKERS_REPOSITORY,
  type SpeakersRepository,
} from '../src/repositories/speakers.repository.js';
import { runCli } from './cli.js';

const USAGE = `Usage: npm run inbox -- <command> [options]

READ-ONLY. Nothing here sends, drafts or changes anything in Gmail: the label folders are only ever opened
with EXAMINE, and INBOX and [Gmail]/All Mail are never opened. MAIL_TRANSPORT picks the Gmail API (default) or IMAP.

  poll [--since <date>] [--dry-run]
                                          read the mug-agents folder, store, triage, link.
                                          --dry-run prints what it WOULD store (envelopes only: no body is
                                          fetched, no model is called, nothing is written)
  compare-transports [--limit n]          M11: the newest n (50) labelled messages through BOTH transports, every
                                          canonical field and the body split compared. Exit 1 on any difference
                                          that specs/M11 does not explain.
                                          Prints field names, ids and lengths, no mail content. Writes nothing
  candidates                              threads carrying only the loose label: subject, sender, date,
                                          thread id. Metadata only: no body is ever fetched for these
  admit <threadId> [--by <name>]          let the system read a candidate thread (bodies, triage, links)
  dismiss <threadId> [--reason "..."]     refuse a candidate's loose label for good (undo: undismiss <threadId>);
                                          labelling it mug-agents later still admits it: exclude-thread is the hard stop
  exclude-thread <threadId> --reason "..." stop reading a thread, even if labelled (until: include-thread)
  include-thread <threadId>               lift an exclusion
  list [--limit n]                        stored messages: id, date, sender, triage, link
  show <messageId> [--raw]                one message and its summary; --raw prints the stored body
  link <messageId> [--speaker <id>] --event <id> [--adopt-address]
                                          link a message to a speaker and event (pauses chasing), or with --event
                                          alone to an event only (no speaker changes, nothing paused). Either way the
                                          event link is yours: no relink rule ever overwrites it. This is how an
                                          ambiguous message from relink is resolved by hand.
                                          --adopt-address also records the sender's address on the speaker, as
                                          ADOPTED from this message (evidence). The other way in is the speakers seed
                                          file (SEEDED: an address you know). A model's output is never an address.
                                          Without the flag nothing about the speaker changes
  relink [--dry-run] [--limit n]          re-run the deterministic linking rules over stored messages. Sender: address
                                          against speakers and contacts, then thread inheritance (messages with no
                                          speaker link). Event (M4d): thread, external id in the body, alias in the
                                          subject, over every message with no event link, platform mail included. Two
                                          candidate events = no link, listed. No Gmail, no model, no name matching, no
                                          date guessing; a stored event link is never changed. --dry-run writes nothing
  repair-bodies [--write]                 apply body normalisation (entities decoded, invisible padding and runs of
                                          whitespace collapsed, the INBOX_BODY_MAX_CHARS cap) to STORED messages. A
                                          dry run by default: prints how many it would change and writes nothing;
                                          --write is required to change a document. Triage results are not touched
  retry-triage <messageId>                run triage again for a message whose triage failed
  retriage                                run EVERY stored message through the current triage (lookup, rules,
                                          then the model for what is left). Each message's tasks are
                                          reconciled with its new triage (see reconcile-tasks)
  reconcile-tasks [--write]               every stored message's inbox tasks against its STORED triage (no
                                          model): one the triage no longer calls for is cancelled with the
                                          reason, one it calls for is raised, one done is never raised again.
                                          A dry run by default; --write is required to change a task
  backfill-addresses [--write]            M9: read, in code, the postal addresses the redaction masks in stored
                                          messages, so the mail pass can offer a venue's address. No Gmail, no
                                          model; dry run unless --write
  backfill-structure                      read List-Unsubscribe and the calendar part of stored messages that
                                          pre-date them (headers and BODYSTRUCTURE only: no body, read-only)
  contacts --no-role                      senders with no role, newest first, with a proposed role and its
                                          evidence where the signals agree. Reads only; poll prints it too
  set-role <address> <role>               what a sender IS to us; roles: ${CONTACT_ROLES.join(' | ')}.
                                          A known sender fixes the intent with no model call
  import-roles --file <json> [--write [--overwrite]]
                                          {"address": "role", ...}; the file holds addresses: keep it git-ignored.
                                          A dry run by default: prints what it would add, what stored role it would
                                          CHANGE (old -> new) and what is unchanged, and writes nothing. --write adds
                                          roles; a change to a role already stored also needs --overwrite (without
                                          it those are skipped and listed)
  export-roles [--file <path>] [--overwrite]
                                          write every stored role in the format import-roles reads (default
                                          private/inbox/roles.json). Roles live in the database: export a file when
                                          you need one, never keep one in sync by hand
  validate-rules [--out <md>]             where the rules and the model's earlier verdicts disagree (names
                                          senders and subjects: --out must be git-ignored)
  export-golden --out <dir> [--mapping <file>] [--limit n] [--intent <intent>]... [--allow-domain <host>]...
                [--refresh-bodies] [--refresh-sender]
                                          anonymised bodies + the model's proposed labels, all "unverified".
                                          Existing files keep their labels. --refresh-bodies ONLY replaces
                                          the body of files already in --out (labels and statuses untouched)
                                          and writes no new file. --refresh-sender rebuilds the sender block
                                          of those files from the contacts today (expected untouched)
  check-golden <dir>                      how many golden fields are still unverified (the eval refuses them);
                                          warns when a file's sender role differs from the contacts today
  migrate-golden <dir>                    one-off: needs_human labels become action_required (values and statuses
                                          kept); needs_human is added as false, verified, for you to review

Required in .env for everything except check-golden and migrate-golden: GMAIL_LABEL and GMAIL_CANDIDATE_LABEL (distinct).
Commands that talk to Gmail (poll) also need GMAIL_API_CLIENT_ID, GMAIL_API_CLIENT_SECRET and GMAIL_API_REFRESH_TOKEN,
or, with MAIL_TRANSPORT=imap, IMAP_USER and IMAP_APP_PASSWORD. compare-transports needs both sets.

import-roles, validate-rules --out and export-golden refuse a path git does not ignore (and one outside any git
repository), and write nothing. --allow-unignored overrides that, with a warning. validate-rules --out also refuses to
replace a file that exists (it may be your work, and an ignored file has no history); --overwrite replaces it.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    since: { type: 'string' },
    'dry-run': { type: 'boolean' },
    write: { type: 'boolean' },
    by: { type: 'string' },
    reason: { type: 'string' },
    limit: { type: 'string' },
    raw: { type: 'boolean' },
    speaker: { type: 'string' },
    'adopt-address': { type: 'boolean' },
    event: { type: 'string' },
    out: { type: 'string' },
    intent: { type: 'string', multiple: true },
    'allow-domain': { type: 'string', multiple: true },
    'refresh-bodies': { type: 'boolean' },
    'refresh-sender': { type: 'boolean' },
    'no-role': { type: 'boolean' },
    mapping: { type: 'string' },
    file: { type: 'string' },
    'allow-unignored': { type: 'boolean' },
    overwrite: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});
const [command, target] = positionals;
/** Where real mail data may be written or read from: git-ignored, unless --allow-unignored. */
const guard = values['allow-unignored'] ? { allowUnignored: true } : {};
if (values.help || !command) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 2);
}
const usage = (): number => {
  console.error(USAGE);
  return 2;
};

/** check-golden needs no labels and no Gmail; the database only to warn about stale sender facts. */
async function runCheckGolden(dir: string): Promise<number> {
  const c = checkGolden(dir);
  for (const line of formatGoldenCheck(dir, c)) console.log(line);
  for (const line of await senderStalenessLines(dir)) console.log(line);
  return c.ok ? 0 : 1;
}

const handle = (err: unknown): number | undefined => {
  if (err instanceof InboxLabelMissingError || err instanceof InboxInputError) {
    console.error(err.message);
    return 2;
  }
  if (
    err instanceof GoldenNotVerifiedError ||
    err instanceof NotGitIgnoredError ||
    err instanceof WouldOverwriteError
  ) {
    console.error(err.message);
    return 2;
  }
  if (err instanceof z.ZodError) {
    console.error(`Invalid input:\n${z.prettifyError(err)}`);
    return 2;
  }
  if (err instanceof ConfigError) {
    console.error(err.message);
    return 1;
  }
  if (err instanceof GmailTransportError) {
    console.error(err.message);
    return 3;
  }
  if (err instanceof ProviderUnavailableError) {
    console.error(`PROVIDER FAILURE (not a model failure): ${err.message}`);
    return 3;
  }
  return undefined;
};

if (command === 'migrate-golden') {
  if (!target) process.exit(usage());
  const m = migrateGoldenActionRequired(target);
  if (m.migrated.length > 0)
    console.log(
      `MIGRATED ${String(m.migrated.length)}: needs_human -> action_required (values and statuses kept), needs_human: false, verified, added: ${m.migrated.join(', ')}`,
    );
  if (m.alreadyCurrent.length > 0)
    console.log(`Already current (left as they are): ${String(m.alreadyCurrent.length)}`);
  for (const u of m.unreadable)
    console.log(`NOT MIGRATED ${u}: not a golden file with expected.needs_human`);
  console.log(
    "Review needs_human (now the model's safety flag: unsure, odd, or instructions aimed at it) and set the few that are true; then run check-golden.",
  );
  process.exit(m.unreadable.length > 0 ? 1 : 0);
}
if (command === 'check-golden') {
  if (!target) process.exit(usage());
  process.exit(await runCheckGolden(target));
}
runCli(
  async (app, config) => {
    const inbox = app.get(InboxService, { strict: false });
    const repairs = app.get(BodyRepairs, { strict: false });
    const roles = app.get(ContactRoles, { strict: false });
    const by = values.by ?? config.APPROVER_NAME ?? userInfo().username;
    switch (command) {
      case 'poll': {
        const label = app.get<{ label: string; candidateLabel: string }>(INBOX_CONFIG, {
          strict: false,
        });
        const r = await inbox
          .poll({
            ...(values.since ? { since: values.since } : {}),
            dryRun: values['dry-run'] === true,
          })
          .finally(() => app.get<GmailClient>(GMAIL_CLIENT, { strict: false }).close());
        for (const line of formatPollReport(r, {
          dryRun: values['dry-run'] === true,
          label: label.label,
        })) {
          console.log(line);
        }
        if (values['dry-run'] !== true)
          for (const line of formatTriageRouting(r)) console.log(line);
        for (const line of formatRolelessSenders(await roles.rolelessSenders())) console.log(line);
        return 0;
      }
      case 'compare-transports': {
        const labels = app.get<InboxConfig>(INBOX_CONFIG, { strict: false });
        const excluded = app.get<ExcludedThreadsRepository>(EXCLUDED_THREADS_REPOSITORY, {
          strict: false,
        });
        const imap = ImapGmailClient.fromCredentials(requireImapCredentials(config), [
          labels.label,
          labels.candidateLabel,
        ]);
        const receivedFallback = new Map<string, string>();
        const api = buildGmailClient('gmail_api', config, labels, (message, f) => {
          if (message === RECEIVED_FALLBACK)
            receivedFallback.set(f['gmailId'] ?? '', f['used'] ?? '');
        });
        const r = await compareTransports(imap, api, {
          label: labels.label,
          limit: values.limit ? Number(values.limit) : 50,
          maxChars: labels.bodyMaxChars,
          isExcluded: async (id) => (await excluded.findByThreadId(id))?.status === 'excluded',
          hasHeader: (ref, name) => imap.hasHeader(ref, name),
          receivedFallback,
        }).finally(() => imap.close());
        for (const line of formatComparison(r, 'imap', 'gmail_api')) console.log(line);
        return comparisonFailed(r) ? 1 : 0;
      }
      case 'contacts': {
        if (values['no-role'] !== true) return usage();
        for (const line of formatRolelessSenders(await roles.rolelessSenders())) console.log(line);
        return 0;
      }
      case 'candidates': {
        const rows = await inbox.listCandidates();
        if (rows.length === 0) {
          console.log('No candidate threads waiting.');
          return 0;
        }
        console.log('Candidate threads (metadata only; the system has read no body):\n');
        for (const c of rows) {
          console.log(
            `  ${c.threadId}  ${c.lastSeenAt.slice(0, 10)}  ${c.from.address}  ${c.subject || '(no subject)'}`,
          );
        }
        console.log(
          '\nadmit <threadId> lets the system read it; dismiss <threadId> refuses it for good.',
        );
        return 0;
      }
      case 'admit': {
        if (!target) return usage();
        await inbox.admit(target, by);
        console.log(`Admitted ${target}. The next poll reads its messages.`);
        return 0;
      }
      case 'dismiss': {
        if (!target) return usage();
        await inbox.dismiss(target, values.reason);
        console.log(
          `Dismissed ${target}: it will not be listed or read again (undo: undismiss ${target}).`,
        );
        return 0;
      }
      case 'undismiss': {
        if (!target) return usage();
        await inbox.undismiss(target);
        console.log(`${target} is a pending candidate again.`);
        return 0;
      }
      case 'exclude-thread': {
        if (!target || !values.reason) return usage();
        await inbox.excludeThread(target, values.reason);
        console.log(
          `Excluded ${target}: nothing further from it is fetched, stored or triaged (undo: include-thread ${target}).`,
        );
        return 0;
      }
      case 'include-thread': {
        if (!target) return usage();
        await inbox.includeThread(target);
        console.log(`Lifted the exclusion on ${target}.`);
        return 0;
      }
      case 'list': {
        const rows = await inbox.listMessages(Number(values.limit ?? 30));
        for (const m of rows) {
          const t = m.triage
            ? `${m.triage.intent}/${m.triage.sentiment_decision}${m.triage.needs_human ? ' NEEDS-HUMAN' : ''}`
            : `triage ${m.triageState}`;
          console.log(
            `${m._id}  ${m.receivedAt.slice(0, 10)}  ${m.from.address}  ${t}  [${m.linkState}]`,
          );
        }
        if (rows.length === 0) console.log('No stored messages.');
        return 0;
      }
      case 'show': {
        if (!target) return usage();
        const m = await inbox.showMessage(target);
        if (!m) {
          console.error(`No inbound message ${target}`);
          return 2;
        }
        console.log(
          `Message ${m._id}  gmail ${m.gmailId}  thread ${m.threadId}\n  from ${m.from.name ?? ''} <${m.from.address}>\n  received ${m.receivedAt}  link: ${m.linkState}${m.linkedSpeakerId ? ` speaker ${m.linkedSpeakerId}` : ''}${m.linkedEventId ? ` event ${m.linkedEventId}` : ''}\n  subject: ${m.subject}`,
        );
        console.log(
          `  attachments: ${m.attachments.map((a) => `${a.filename} (${a.mimeType}, ${String(a.sizeBytes)} B)`).join('; ') || 'none'}`,
        );
        console.log(`\nTriage (${m.triageState}):`);
        console.log(
          m.triage
            ? JSON.stringify(m.triage, null, 2)
            : m.triageFailure
              ? `  failed: ${m.triageFailure.join('; ')}`
              : '  pending',
        );
        if (values.raw) {
          console.log(
            `\n----- RAW BODY (stored; never sent to a model) -----\n${(await inbox.getRawBody(m._id)) ?? ''}\n----- END -----`,
          );
        } else {
          console.log('\n(--raw prints the stored body)');
        }
        return 0;
      }
      case 'link': {
        if (!target || !values.event) return usage();
        const m = await inbox.link(target, values.speaker, values.event, {
          adoptAddress: values['adopt-address'] === true,
        });
        if (m.adoptedAddress) {
          console.log(
            `Recorded the sender's address on the speaker: their next message will be an email draft.`,
          );
        }
        console.log(
          values.speaker
            ? `Linked ${m._id} to speaker ${values.speaker} for event ${values.event} (confirmed by you). Chasing for that speaker and event is paused until you act.`
            : `Linked ${m._id} to event ${values.event} (confirmed by you). No speaker was linked; run "inbox relink" to let the rest of its thread follow.`,
        );
        return 0;
      }
      case 'retry-triage': {
        if (!target) return usage();
        const m = await inbox.retryTriage(target);
        console.log(`Triage is now: ${m.triageState}`);
        return 0;
      }
      case 'repair-bodies': {
        const r = await repairs.repairBodies({ write: values.write === true });
        console.log(
          `${r.written ? 'WRITTEN' : 'DRY RUN: nothing written (add --write to apply)'}. Considered ${String(r.considered)} stored message(s): ${r.written ? 'changed' : 'would change'} ${String(r.wouldChange)} (${String(r.wouldTruncate)} cut by the cap; ${String(r.charsRemoved)} characters of body removed); already normalised ${String(r.alreadyNormalised)}; left alone because the stored body is "undefined" or "null" (re-fetch it instead) ${String(r.leftAloneBadBody)}.`,
        );
        console.log(
          `Quoted history ${r.written ? 'split off' : 'would be split off'} in ${String(r.split)} message(s): ${String(r.charsMovedOut)} characters moved out of bodyText into bodyFull.`,
        );
        console.log(`Five longest bodies ${r.written ? 'after this run' : 'after a --write run'}:`);
        for (const l of r.longestAfter)
          console.log(
            `  ${String(l.length).padStart(6)} chars  ${l.id} (gmailId ${l.gmailId})${l.truncated ? '  CUT BY THE CAP' : ''}`,
          );
        if (r.unrepairable.length > 0) {
          console.log(
            `CANNOT BE REPAIRED (${String(r.unrepairable.length)}): the original body was never stored, so only a re-fetch from IMAP can recover it:`,
          );
          for (const u of r.unrepairable)
            console.log(`  ${u.id} (gmailId ${u.gmailId}): ${u.reason}`);
        }
        if (r.written && r.wouldChange > 0)
          console.log(
            'Triage results were not touched: run "inbox retriage" to triage the new input.',
          );
        return 0;
      }
      case 'relink': {
        const r = await inbox.relink({
          dryRun: values['dry-run'] === true,
          ...(values.limit ? { limit: Number(values.limit) } : {}),
        });
        for (const line of formatRelink(r)) console.log(line);
        return 0;
      }
      case 'retriage': {
        const r = await inbox.retriage();
        console.log(
          `Triaged ${String(r.triaged)}; triage failed ${String(r.triageFailed)}; stopped at the per-message deadline ${String(r.triageDeadlineStopped)}; left pending (provider outage) ${String(r.triagePending)}.`,
        );
        console.log(`Considered ${String(r.considered)} stored message(s).`);
        for (const line of formatTriageRouting(r)) console.log(line);
        console.log(formatTaskReconciliation(r.tasks));
        return 0;
      }
      case 'reconcile-tasks': {
        const r = await inbox.reconcileAllTasks({ write: values.write === true });
        console.log(
          `${r.written ? '' : 'DRY RUN: nothing written (--write to apply). '}Considered ${String(r.considered)} triaged message(s); left alone (triage pending) ${String(r.skippedPending)}.`,
        );
        console.log(formatTaskReconciliation(r.tasks, !r.written));
        return 0;
      }
      case 'backfill-addresses': {
        const r = await repairs.backfillAddresses({ write: values.write === true });
        console.log(
          `${r.written ? '' : 'DRY RUN: nothing written. '}Stored messages not yet read for addresses: ${String(r.considered)}; with an address the redaction masks: ${String(r.withAddresses)} (${String(r.addresses)} address(es)).${r.written ? ' Stored.' : ' Run with --write to store them.'}`,
        );
        return 0;
      }
      case 'backfill-structure': {
        const r = await inbox
          .backfillStructure()
          .finally(() => app.get<GmailClient>(GMAIL_CLIENT, { strict: false }).close());
        console.log(
          `Needed ${String(r.needed)}; checked ${String(r.checked)} (List-Unsubscribe on ${String(r.withListUnsubscribe)}, calendar part on ${String(r.withCalendarPart)}); not found in either label folder ${String(r.notFound)}.`,
        );
        return 0;
      }
      case 'set-role': {
        const role = positionals[2];
        if (!target || !role || !(CONTACT_ROLES as readonly string[]).includes(role)) {
          console.error(`role must be one of: ${CONTACT_ROLES.join(', ')}`);
          return 2;
        }
        const r = await roles.setContactRole(target, role as (typeof CONTACT_ROLES)[number], by);
        console.log(`${target}: ${role} (${r}).`);
        return 0;
      }
      case 'import-roles': {
        if (!values.file) return usage();
        assertGitIgnored(values.file, guard);
        const file = RolesFileSchema.parse(JSON.parse(readFileSync(values.file, 'utf8')));
        const write = values.write === true;
        const overwrite = values.overwrite === true;
        const r = await roles.importRoles(file, { write, overwrite, by });
        for (const line of formatRoleImport(r.plan, { write, overwrite, ...r })) console.log(line);
        return 0;
      }
      case 'export-roles': {
        const out = values.file ?? DEFAULT_ROLES_EXPORT;
        assertGitIgnored(out, guard);
        assertNotOverwriting(out, { overwrite: values.overwrite === true });
        const text = await roles.exportRoles();
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, text);
        console.log(`Wrote ${out}: every stored role (holds addresses; it is git-ignored).`);
        return 0;
      }
      case 'validate-rules': {
        const report = validateRules(await inbox.validationInputs());
        const md = renderValidation(report);
        if (values.out) {
          assertGitIgnored(values.out, guard);
          assertNotOverwriting(values.out, { overwrite: values.overwrite === true });
          mkdirSync(dirname(values.out), { recursive: true });
          writeFileSync(values.out, `${md}\n`);
          console.log(`Wrote ${values.out} (names senders and subjects).`);
        }
        console.log(
          `${String(report.modelNoise)} model-noise message(s): rules agree on ${String(report.noiseVerdicts.caughtAsNoise)}, say something else on ${String(report.noiseVerdicts.ruleSaysOther)}, no rule matched ${String(report.noiseVerdicts.notCaught)}, not judged ${String(report.noiseVerdicts.unjudged)}. ${String(report.disagreements.length)} disagreement(s) in total.`,
        );
        return 0;
      }
      case 'export-golden': {
        if (!values.out) return usage();
        const inboxLists = app.get<{ documentShareSenders: string[]; relaySenders: string[] }>(
          INBOX_CONFIG,
          { strict: false },
        );
        const r = await exportGolden(
          {
            inbound: app.get<InboundMessagesRepository>(INBOUND_MESSAGES_REPOSITORY, {
              strict: false,
            }),
            speakers: app.get<SpeakersRepository>(SPEAKERS_REPOSITORY, { strict: false }),
            organisations: app.get<OrganisationsRepository>(ORGANISATIONS_REPOSITORY, {
              strict: false,
            }),
            contacts: app.get<ContactsRepository>(CONTACTS_REPOSITORY, { strict: false }),
            excluded: app.get<ExcludedThreadsRepository>(EXCLUDED_THREADS_REPOSITORY, {
              strict: false,
            }),
            triager: app.get<Triager>(TRIAGER, { strict: false }),
            documentShareSenders: inboxLists.documentShareSenders,
            relaySenders: inboxLists.relaySenders,
          },
          {
            outDir: values.out,
            ...(values.mapping ? { mappingPath: values.mapping } : {}),
            ...(values.limit ? { limit: Number(values.limit) } : {}),
            ...(values.intent?.length ? { intents: values.intent } : {}),
            ...(values['allow-domain']?.length ? { allowDomains: values['allow-domain'] } : {}),
            ...(values['refresh-bodies'] ? { refreshBodies: true } : {}),
            ...(values['refresh-sender'] ? { refreshSender: true } : {}),
            ...(values['allow-unignored'] ? { allowUnignored: true } : {}),
          },
        );
        if (values.intent?.length) {
          const bad = values.intent.filter(
            (i) => !(TRIAGE_INTENTS as readonly string[]).includes(i),
          );
          if (bad.length > 0) console.log(`Unknown intent(s): ${bad.join(', ')}`);
          console.log(
            `Intent filter ${values.intent.join(', ')}: ${String(r.matched)} message(s) matched, ${String(r.written.length)} exported.`,
          );
        }
        if (r.tagged.length > 0)
          console.log(
            `TAGGED with their message id (from the old record in the mapping file, now dropped; labels untouched): ${r.tagged.join(', ')}`,
          );
        for (const u of r.notUpgraded) console.log(`NOT UPGRADED ${u.id}: ${u.reason}`);
        if (r.upgraded.length > 0)
          console.log(
            `UPGRADED in place (new fields added, labels and statuses untouched): ${r.upgraded.join(', ')}`,
          );
        if (r.bodyChanged.length > 0)
          console.log(
            `BODY WOULD DIFFER from the stored one (file body NOT changed; spot-check these labels yourself): ${r.bodyChanged.join(', ')}`,
          );
        for (const x of r.refreshed)
          console.log(
            `BODY REFRESHED ${x.id}: ${String(x.before)} -> ${String(x.after)} chars (labels and statuses untouched)`,
          );
        for (const x of r.senderRefreshed) console.log(formatSenderRefresh(x));
        for (const x of r.senderNotRefreshed)
          console.log(`SENDER NOT REFRESHED ${x.id}: ${x.reason}`);
        if (values['refresh-sender'])
          console.log(
            `Sender facts changed in ${String(r.senderRefreshed.length)} file(s); could not be rebuilt in ${String(r.senderNotRefreshed.length)}. Labels and statuses untouched.`,
          );
        if (values['refresh-bodies'])
          console.log(
            `Bodies refreshed: ${String(r.refreshed.length)}. Refresh only: ${String(r.notExportedRefreshOnly)} matching message(s) without a file were NOT exported (run without --refresh-bodies to export them).`,
          );
        for (const x of r.refusedResidual) {
          console.log(
            `REFUSED ${x.id}: not written, personal data survived anonymisation: ${x.residuals.map((q) => `${q.kind} "${q.match}"`).join('; ')}`,
          );
        }
        if (r.refusedResidual.length > 0) {
          const byKind = new Map<string, number>();
          for (const x of r.refusedResidual)
            for (const k of new Set(x.residuals.map((q) => q.kind)))
              byKind.set(k, (byKind.get(k) ?? 0) + 1);
          console.log(
            `${String(r.refusedResidual.length)} message(s) REFUSED for personal data (${[...byKind].map(([k, n]) => `${k}: ${String(n)}`).join(', ')}). Fix the anonymiser for these.`,
          );
        }
        for (const w of r.domainWarnings)
          console.log(`WARNING ${w.id}: written with host(s) ${w.domains.join(', ')}`);
        if (r.domainWarnings.length > 0)
          console.log(
            `${String(r.domainWarnings.length)} file(s) written with a host not on the public list. A website is not personal data; look at them, and pass --allow-domain <host> to silence one.`,
          );
        for (const sk of r.skippedNoRedaction) {
          console.log(`SKIPPED ${sk.id}: ${sk.reason}`);
        }
        console.log(
          `Wrote ${String(r.written.length)} golden file(s) to ${values.out}; already in --out ${String(r.skippedAlreadyExported)}; left alone (exist) ${String(r.skippedExisting)}; skipped (excluded threads) ${String(r.skippedExcluded)}; SKIPPED for want of a real redacted body ${String(r.skippedNoRedaction.length)}.`,
        );
        if (values['refresh-sender'] || values['refresh-bodies']) return 0;
        console.log(
          `Every label is "unverified". Correct the files, mark each field "verified", then: npm run inbox -- check-golden ${values.out}`,
        );
        console.log(
          'The pseudonym mapping holds the real names: keep it out of git (it is written next to the files by default).',
        );
        return 0;
      }
    }
    return usage();
  },
  handle,
  [InboxModule],
);
