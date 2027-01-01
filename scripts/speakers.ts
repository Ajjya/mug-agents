import { userInfo } from 'node:os';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { EventNotFoundError } from '../src/agents/planner/plan-persistence.js';
import { SpeakersService } from '../src/agents/speakers/speakers.service.js';
import {
  MessageNotFoundError,
  MessageNotSendableError,
  SpeakerNotFoundError,
  SpeakerNotInEventError,
} from '../src/agents/speakers/speakers.store.js';
import { who } from '../src/agents/speakers/format.js';
import { IllegalTransitionError } from '../src/agents/speakers/transitions.js';
import { MESSAGE_KINDS } from '../src/domain/message.schema.js';
import { SPEAKER_STATUSES } from '../src/domain/speaker.schema.js';
import { EmbeddingMismatchError, EmbeddingUnavailableError } from '../src/retrieval/embedder.js';
import { SpeakerSuggester } from '../src/retrieval/suggest-speakers.js';
import { runCli } from './cli.js';

const USAGE = `Usage: npm run speakers -- <command> [options]

  list --event <id> [--all]            pipeline table: speaker, status, last sent, then the event's
                                       messages. Superseded and rejected drafts are hidden unless --all
  show <messageId>                     one draft, readable (copy it out from here)
  sent <messageId> [--by <name>]       record that you sent it
  sent --speaker <id> --event <id> --kind <kind> --on <date> [--round <n>] [--by <name>]
                                       record a send done OUTSIDE this system (no draft exists): a
                                       message already sent, no text, dated --on.
                                       Recording the same send again changes nothing
  add <speakerId> --event <id> [--status idea]
  add --speakers <id,id,id> --event <id> [--status idea]
                                       START speakers in the event's pipeline: creates each one's entry
                                       (default status idea). Running it twice leaves one entry and says
                                       so. An id, or a seeded handle such as "ana-ferreira"; an unknown
                                       speaker or event refuses the whole command, nothing is written
  remove <speakerId> --event <id> [--reason "..."]
                                       NOT a delete: sets the entry to declined, with a reason, and keeps
                                       everything (messages, history). Refused if declining is no longer
                                       possible (slides received, thanked)
  status <speakerId> --event <id> --set <status>
                                       record what happened (checked against the transition table)
  candidates [--event <id>] [--topic "..."]
                                       speakers who could talk on a topic (M3's suggestSpeakers);
                                       with --event the topic defaults to its theme, and speakers
                                       already in its pipeline are marked

No command here writes message text (switched off 30 Dec 2026) and nothing is ever sent: you write and send
it yourself, then say so with "sent --speaker".`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    event: { type: 'string' },
    set: { type: 'string' },
    status: { type: 'string' },
    speakers: { type: 'string' },
    reason: { type: 'string' },
    by: { type: 'string' },
    topic: { type: 'string' },
    speaker: { type: 'string' },
    kind: { type: 'string' },
    on: { type: 'string' },
    round: { type: 'string' },
    now: { type: 'string' },
    all: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});
const [command, target] = positionals;
if (values.help || !command) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 2);
}

const usage = (): number => {
  console.error(USAGE);
  return 2;
};
const now = values.now ? new Date(values.now) : new Date();
if (Number.isNaN(now.getTime())) {
  console.error(`--now must be an ISO date, got "${values.now ?? ''}"`);
  process.exit(2);
}

runCli(
  async (app, config) => {
    const service = app.get(SpeakersService, { strict: false });
    switch (command) {
      case 'list': {
        if (!values.event) return usage();
        const { rows, messages, hidden } = await service.list(values.event, {
          all: values.all === true,
        });
        const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length));
        console.log(`${pad('SPEAKER', 56)}${pad('STATUS', 19)}LAST SENT`);
        for (const r of rows) {
          const last = r.lastSent ? `${r.lastSent.kind} ${r.lastSent.at.slice(0, 10)}` : '-';
          console.log(`${pad(who(r.name, r.speakerId), 56)}${pad(r.status, 19)}${last}`);
        }
        console.log(`\nMESSAGES (${String(messages.length)})`);
        for (const m of messages) {
          const flags = [m.needsApproval ? 'needs approval' : '', m.recorded ? 'recorded' : '']
            .filter(Boolean)
            .join(', ');
          console.log(
            `  ${m.id}  ${pad(who(m.speakerName, m.speakerId), 56)}${pad(`${m.kind} #${String(m.round)}`, 20)}${pad(m.status, 11)}${m.at.slice(0, 10)}${flags ? `  (${flags})` : ''}`,
          );
        }
        if (messages.length === 0) console.log('  none');
        if (hidden > 0)
          console.log(
            `  (${String(hidden)} superseded or rejected hidden: use --all to show them)`,
          );
        console.log(
          '\nThe pipeline is only as current as what it has been told: a reply changes no status.',
        );
        return 0;
      }
      case 'show': {
        if (!target) return usage();
        const { message: m, speakerId, speakerName, emails, handles } = await service.show(target);
        console.log(
          `Message ${m._id}  [${m.status}]${m.needsApproval ? '  (first contact: needs approval)' : ''}`,
        );
        console.log(
          `  to ${who(speakerName, speakerId)} on ${m.channel}${emails[0] ? ` <${emails[0]}>` : ''}${m.channel !== 'email' ? ` (${handles[m.channel] ?? 'no handle'})` : ''}`,
        );
        console.log(`  ${m.kind} round ${String(m.round)}; ${m.reason}`);
        if (m.sentAt) console.log(`  sent ${m.sentAt} by ${m.sentBy ?? '?'}`);
        if (m.rejectionReason)
          console.log(`  rejected${m.rejectedAt ? ` ${m.rejectedAt}` : ''}: ${m.rejectionReason}`);
        console.log(
          m.body === ''
            ? `\nSubject: ${m.subject}\n\n(no text: this send was recorded, not drafted here)\n`
            : `\nSubject: ${m.subject}\n\n${m.body}\n`,
        );
        console.log('Facts (from the event record):');
        for (const [k, v] of Object.entries(m.facts)) console.log(`  ${k}: ${v}`);
        return 0;
      }
      case 'sent': {
        const by = values.by ?? config.APPROVER_NAME ?? userInfo().username;
        if (target) {
          const m = await service.sent(target, by, now);
          console.log(`Recorded: ${m.kind} ${m._id} sent ${m.sentAt ?? ''} by ${m.sentBy ?? by}.`);
          return 0;
        }
        // No messageId: a send done outside this system.
        if (!values.speaker || !values.event || !values.kind || !values.on) return usage();
        const r = await service.recordSent(
          {
            eventId: values.event,
            speakerId: values.speaker,
            kind: z.enum(MESSAGE_KINDS).parse(values.kind),
            on: values.on,
            by,
            ...(values.round ? { round: z.coerce.number().int().min(1).parse(values.round) } : {}),
          },
          now,
        );
        console.log(
          r.created
            ? `Recorded: ${r.message.kind} round ${String(r.message.round)} (${r.message._id}) sent ${r.message.sentAt ?? ''}, outside this system.`
            : `Already recorded: ${r.message.kind} round ${String(r.message.round)} (${r.message._id}); nothing changed.`,
        );
        return 0;
      }
      case 'add': {
        const refs = [...(target ? [target] : []), ...(values.speakers?.split(',') ?? [])]
          .map((r) => r.trim())
          .filter(Boolean);
        if (refs.length === 0 || !values.event) return usage();
        const status = z.enum(SPEAKER_STATUSES).parse(values.status ?? 'idea');
        const r = await service.addToEvent(refs, values.event, status, now);
        for (const sp of r.added)
          console.log(`Added ${who(sp.name, sp._id)} to the pipeline as ${status}.`);
        for (const e of r.existed) {
          console.log(
            `${who(e.speaker.name, e.speaker._id)} already has an entry for this event (${e.status}): nothing changed.`,
          );
        }
        console.log(
          `${String(r.added.length)} added, ${String(r.existed.length)} already there. See them: npm run speakers -- list --event ${values.event}`,
        );
        return 0;
      }
      case 'remove': {
        if (!target || !values.event) return usage();
        const by = values.by ?? config.APPROVER_NAME ?? userInfo().username;
        const reason = values.reason?.trim() || `removed from the pipeline by ${by}`;
        const r = await service.removeFromEvent(target, values.event, reason, now);
        console.log(
          r.alreadyDeclined
            ? `${who(r.speaker.name, r.speaker._id)} is already declined for this event: nothing changed.`
            : `${who(r.speaker.name, r.speaker._id)}: ${r.from} -> declined (reason: ${reason}). This is NOT a delete: the entry, its messages and its history are all still there; "status --set idea" brings them back.`,
        );
        return 0;
      }
      case 'status': {
        if (!target || !values.event || !values.set) return usage();
        const to = z.enum(SPEAKER_STATUSES).parse(values.set);
        const r = await service.setStatus(target, values.event, to, now);
        const sp = await service.speakerNames([target]);
        console.log(`${who(sp.get(target) ?? target, target)}: ${r.from} -> ${r.to}`);
        return 0;
      }
      case 'candidates': {
        const ctx = values.event ? await service.candidateContext(values.event) : undefined;
        const topic = values.topic ?? ctx?.topic;
        if (!topic) return usage();
        const r = await app.get(SpeakerSuggester, { strict: false }).suggest(topic);
        if (r.suggestions.length === 0) {
          console.log(r.message ?? `Nothing in the corpus matches "${topic}".`);
          return 0;
        }
        console.log(`Speakers for "${topic}":\n`);
        for (const s of r.suggestions) {
          const status = ctx?.inPipeline.get(s.speaker.id);
          console.log(
            `${who(s.speaker.name, s.speaker.id)}${status ? `  [already in this event's pipeline: ${status}]` : ''}\n  ${s.reason}`,
          );
          for (const c of s.citations) console.log(`  cites ${c.id}`);
        }
        return 0;
      }
    }
    return usage();
  },
  (err) => {
    if (
      err instanceof EventNotFoundError ||
      err instanceof MessageNotFoundError ||
      err instanceof MessageNotSendableError ||
      err instanceof SpeakerNotInEventError ||
      err instanceof SpeakerNotFoundError ||
      err instanceof IllegalTransitionError ||
      err instanceof EmbeddingUnavailableError ||
      err instanceof EmbeddingMismatchError
    ) {
      console.error(err.message);
      return 2;
    }
    if (err instanceof z.ZodError) {
      console.error(`Invalid input:\n${z.prettifyError(err)}`);
      return 2;
    }
    return undefined;
  },
);
