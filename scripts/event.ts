import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import type { Db } from 'mongodb';
import { isEntityId } from '../src/domain/common.js';
import { organisationNamed } from '../src/domain/event-identity.js';
import {
  EVENT_PHASES,
  LocalTimeSchema,
  isChatOutput,
  isPublishedOutput,
  PRODUCED_OUTPUTS,
  PUBLISHED_OUTPUTS,
  RUN_OF_SHOW_KINDS,
  VENUE_MODES,
  type Capacity,
  type Event,
  type EventPhase,
  type EventSpeaker,
  type ListingSchema,
  type PersonRef,
  type Produced,
  type ProducedOutput,
  type RunOfShowItem,
  type RunOfShowKind,
  type RunnerRef,
  type VenueMode,
} from '../src/domain/event.schema.js';
import type { z } from 'zod';
import { STRUCTURED_CALL } from '../src/llm/llm.module.js';
import type { StructuredCall } from '../src/llm/structured.js';
import { MONGO_DB } from '../src/mongo/tokens.js';
import { MongoProposalsRepository } from '../src/intake/proposals.repository.js';
import { receiptsState, inboxOwners } from '../src/events/receipt-files.js';
import { declareWrite, typedCommand, type WriteSource } from '../src/record/provenance.js';
import { withUnset } from '../src/repositories/base.repository.js';
import { EventAdmin, EventAdminError } from '../src/events/event-admin.js';
import { eventMailReaderFor } from '../src/events/event-mail.js';
import { readDocx } from '../src/events/docx.js';
import { parseEventDocument, foldName } from '../src/events/import-document.js';
import { planImport, unplacedAfter, type Effect } from '../src/events/import-plan.js';
import { applyImport } from '../src/events/import-apply.js';
import { MaterialError, storePhoto, storeSpeakerDeck } from '../src/events/material.js';
import { createSpeakerFromName } from '../src/events/new-speaker.js';
import { recordContextLoader } from '../src/events/record-context.js';
import { reportInputOf } from '../src/events/expense-produce.js';
import { localToUtcIso } from '../src/events/local-time.js';
import {
  PublicationError,
  Publications,
  renderPublished,
  reportDone,
} from '../src/events/publications.js';
import { readiness, renderReadiness } from '../src/events/readiness.js';
import { segmentSpeakers, withSpeakers } from '../src/events/talk-order.js';
import {
  renderBrief,
  renderShow,
  describeSource,
  imageSourceLine,
  segmentLine,
} from '../src/events/record-view.js';
import { sourceOfImage } from '../src/deck/deck-slides.js';
import {
  contextLine,
  extractSpeaker,
  extractVenue,
  inferIntakeKind,
  leadingNumber,
  type IntakeKind,
} from '../src/events/speaker-intake.js';
import { recordedValues, suggestFromMail, type SuggestionView } from '../src/events/suggest.js';
import {
  ORGANISATIONS_REPOSITORY,
  type OrganisationsRepository,
} from '../src/repositories/organisations.repository.js';
import { EVENTS_REPOSITORY, type EventsRepository } from '../src/repositories/events.repository.js';
import {
  SPEAKERS_REPOSITORY,
  type SpeakersRepository,
} from '../src/repositories/speakers.repository.js';
import { runCli } from './cli.js';
import { Confirmer, confirmAll } from './event-confirm.js';
import {
  ExpenseUsageError,
  expenseCommand,
  produceReportCommand,
  receiptsCommand,
} from './event-expense.js';

const USAGE = `Usage: npm run event -- <command> [options]

The event record (M5). Every write is a proposal you confirm, field by field, at the terminal. Without a terminal,
the proposals are printed and nothing is written.

  show <id>                     the whole record; first, the activation form's questions in the form's own order
  brief <id>                    the record as the event document you used to keep
  missing <id>                  each output's state: blocked (what must exist first, and whose work it is), ready
                                (with how the timing stands; a lead time is guidance, never a gate) or done
  produced <id> --what <output> [--speaker <id>] [--on YYYY-MM-DD] [--url <where it is>] [--file <the form attached>]
                                records an output as DONE (missing then reports it so). Outputs:
                                ${PRODUCED_OUTPUTS.join(', ')}. A speaker_post names --speaker.
                                For ${PUBLISHED_OUTPUTS.join(', ')} that means published, and needs --url
                                For expense_report, --file names the one you attached, if not the newest
  handover <id> --what <output> [--speaker <id>] --file <text file> [--image <file>]
                                what a generator calls when it finishes: the text (and image) of an announcement, a
                                speaker_post, the listing or a thank_you_post exists, and is NOT published; or the text of the
                                mc_script, which is only read from (no --image). Files are
                                copied into the event's folder. Asks nothing: no fact changes. Waiting ones: GET /api/waiting
  import --file <doc.docx> (--title "..." [--phase <p>] | --event <id>)
                                reads your event document IN CODE (no model) and proposes every field it can fill,
                                each beside the line it came from. --title creates the event; --event fills only the
                                empty fields of one. Ends with every line of the document that had nowhere to go
  set <id> --field <path> --value <v> | --clear
                                one field. Paths: city, startTime, endTime, displayTitle, capacity, venue.mode, venue.arrivalTime,
                                listing.<field>, speakers.<speakerId>.<field> (affiliation, language, title,
                                displayTitle, abstract, aboutTheAuthor, durationMinutes). A displayTitle is the short
                                one for the deck, when the title does not fit its slide
  co-host <id> --remove <orgId>
                                takes an organisation off the event's co-hosts. The organisation itself stays (if no
                                event refers to it any more, "npm run events -- unreferenced" lists it)
  notes <id> --remove-line "..."
                                removes ONE line of the event's notes, matched exactly (spaces at its ends aside).
                                Never edits a line. The ledger keeps the notes as they were
  venue <id> [--organisation <orgId>] [--name "..."] [--address "..."] [--capacity n [--source "..."]]
             [--mode physical|virtual|tbc] [--arrival HH:MM]
                                the venue. Name and address live on the venue organisation. A capacity you type is
                                recorded as yours (--source: where you have it from)
  intake --event <id> [--kind speaker|venue] [--speaker <id>] [--file <path>]
                                pasted text (stdin, or --file) -> proposed fields, each a verbatim span of the text.
                                Calls a model
  suggest <id>                  values for EMPTY fields from the mail linked to this event, each with its message and
                                sentence. Calls a model, on linked mail only
  photo --event <id> [--speaker <id>] --file <path> --source "..."
                                stores a photo YOU supply (never fetched), with where it came from in your words.
                                No --speaker: a photo of the event. A phone's HEIC is converted to JPEG, original kept
  deck --event <id> --speaker <id> --file <path>
  run-of-show <id> [list]
  run-of-show <id> add --kind <k> [--speaker <id> [--co-speaker <id>]...] [--presenter-speaker <id> | --presenter-contact <id> |
                   --presenter-name "..."] (--run-by-contact <id> | --run-by-me | --run-by-name "...") [--at <n>]
                   [--notes "..."]
  run-of-show <id> reorder --from <n> --to <m>
  run-of-show <id> speakers --at <n> --speaker <id> [--co-speaker <id>]...
                                who gives that talk, in the order they show on its slide
  run-of-show <id> assign --at <n> (--run-by-contact <id> | --run-by-me | --run-by-name "...")
  run-of-show <id> remove --at <n>
  outcome <id> --attendance <n> --went-well "..." --went-badly "..."
  receipts <id> --dir <folder> [--date-order dmy|mdy]
                                reads each receipt PDF (text layer, or OCR for a photographed one) and prints a
                                finished DRAFT as one table: date, merchant, amounts as printed, category and
                                reimbursability by printed words, a description from the item names, the rule that
                                set the category, and flags. Asks nothing; writes nothing to the record (the draft is
                                kept under private/). Calls a model. Dates other than YYYY-MM-DD need --date-order:
                                day and month are never guessed (Portuguese invoices: dmy)
  expense <id> accept           writes the last receipts draft, exactly as shown, to the record
  expense <id> [list]           the lines, their receipts and the computed totals
  expense <id> form             the lines as the expense form's rows (MM/DD/YY) and totals. Refused while a line has
                                neither its receipt nor a recorded reason why there is none, a receipt has no line, or
                                the lines do not add up to one total
  expense <id> produce [--check]
                                the two files for the closing form: the expense report (.xlsx, your name, email, phone,
                                address and signature filled in where they are set up) and its receipts as one PDF, in
                                the order of its rows. The same refusals as "form", the PDF's page order, and every total
                                recalculated with LibreOffice; nothing is
                                written unless all of it holds. The daily run does the same the morning after. --check writes nothing at all. Once you have attached
                                them: produced <id> --what expense_report
  expense <id> check --form <filled.xlsx>
                                the filled form against the record: spellings, dates, split lines, sample rows, totals
  expense <id> add --date YYYY-MM-DD --merchant "as printed" --description "..." --amount 12,30
                   --category travel|food_beverage|other [--currency EUR]
                   --no-receipt-reason "paid cash, no receipt issued"   a line with a receipt is made from the receipt
  expense <id> set --at <n> --field date|merchant|description|category|amount|currency|no-receipt-reason --value "..."
  expense <id> remove --at <n>

Run-of-show kinds: ${RUN_OF_SHOW_KINDS.join(', ')}. Positions are 1-based.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    event: { type: 'string' },
    file: { type: 'string' },
    title: { type: 'string' },
    phase: { type: 'string' },
    field: { type: 'string' },
    value: { type: 'string' },
    'no-receipt-reason': { type: 'string' },
    clear: { type: 'boolean' },
    organisation: { type: 'string' },
    name: { type: 'string' },
    address: { type: 'string' },
    capacity: { type: 'string' },
    mode: { type: 'string' },
    arrival: { type: 'string' },
    kind: { type: 'string' },
    speaker: { type: 'string' },
    'co-speaker': { type: 'string', multiple: true },
    source: { type: 'string' },
    'presenter-speaker': { type: 'string' },
    'presenter-contact': { type: 'string' },
    'presenter-name': { type: 'string' },
    'run-by-contact': { type: 'string' },
    'run-by-me': { type: 'boolean' },
    'run-by-name': { type: 'string' },
    at: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    notes: { type: 'string' },
    attendance: { type: 'string' },
    'went-well': { type: 'string' },
    'went-badly': { type: 'string' },
    dir: { type: 'string' },
    'date-order': { type: 'string' },
    date: { type: 'string' },
    merchant: { type: 'string' },
    description: { type: 'string' },
    amount: { type: 'string' },
    category: { type: 'string' },
    currency: { type: 'string' },
    form: { type: 'string' },
    check: { type: 'boolean' },
    what: { type: 'string' },
    url: { type: 'string' },
    image: { type: 'string' },
    on: { type: 'string' },
    remove: { type: 'string' },
    'remove-line': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});
const [command, target, sub] = positionals;

function usage(): number {
  console.error(USAGE);
  return 2;
}

class UsageError extends Error {}

const LISTING_BOOLEANS = new Set(['free', 'foodProvided', 'registrationRestricted']);
const TALK_FIELDS = new Set([
  'affiliation',
  'language',
  'title',
  'displayTitle',
  'abstract',
  'aboutTheAuthor',
  'durationMinutes',
]);

runCli(
  async (app, config) => {
    if (values.help || !command) return usage();
    const events = app.get<EventsRepository>(EVENTS_REPOSITORY, { strict: false });
    const organisations = app.get<OrganisationsRepository>(ORGANISATIONS_REPOSITORY, {
      strict: false,
    });
    const speakers = app.get<SpeakersRepository>(SPEAKERS_REPOSITORY, { strict: false });
    const db = app.get<Db>(MONGO_DB, { strict: false });
    const mail = eventMailReaderFor(db);
    const admin = new EventAdmin(events, config.EVENT_TIME_ZONE);
    const timeZone = config.EVENT_TIME_ZONE;
    const ctxOf = recordContextLoader(db, config, organisations, speakers, process.cwd());
    const eventArg = (v: string | undefined): string => {
      if (!v || !isEntityId(v)) throw new UsageError('an event id is required');
      return v;
    };
    const confirmer = new Confirmer();
    const noTerminal = (): void => {
      if (!confirmer.interactive) console.log('\nNo terminal to confirm at: nothing was written.');
    };

    try {
      switch (command) {
        case 'show': {
          console.log(renderShow(await ctxOf(await admin.find(eventArg(target)))));
          return 0;
        }
        case 'brief': {
          process.stdout.write(renderBrief(await ctxOf(await admin.find(eventArg(target)))));
          return 0;
        }
        case 'missing': {
          const e = await admin.find(eventArg(target));
          console.log(`${e.title} (${e._id})\n`);
          const ctx = await ctxOf(e);
          console.log(
            renderReadiness(readiness(ctx, new Date(), receiptsState(e._id, process.cwd())), ctx),
          );
          return 0;
        }
        case 'produced': {
          const e = await admin.find(eventArg(target));
          const output = values.what as ProducedOutput | undefined;
          if (!output || !(PRODUCED_OUTPUTS as readonly string[]).includes(output)) return usage();
          if ((output === 'speaker_post') !== (values.speaker !== undefined))
            throw new UsageError('--speaker is given for a speaker_post, and only for one');
          if (values.speaker !== undefined) {
            const id = values.speaker;
            if (!(e.speakers ?? []).some((t) => t.speakerId.toLowerCase() === id.toLowerCase()))
              throw new UsageError(`speaker ${id} is not on this event's record`);
          }
          const day = values.on ?? new Date().toISOString().slice(0, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new UsageError('--on is YYYY-MM-DD');
          if (isPublishedOutput(output) !== (values.url !== undefined))
            throw new UsageError(
              `--url is given for ${PUBLISHED_OUTPUTS.join(', ')}, and only then`,
            );
          if (isPublishedOutput(output) && values.url !== undefined) {
            console.log(`Published: ${output} on ${day}, ${values.url}`);
            if (!(await confirmer.yes('Write it?'))) {
              noTerminal();
              return 0;
            }
            const done = await app.get(Publications, { strict: false }).markPublished(
              {
                eventId: e._id,
                output,
                url: values.url,
                ...(values.on ? { at: `${day}T00:00:00.000Z` } : {}),
                ...(values.speaker ? { speakerId: values.speaker } : {}),
              },
              { via: 'typed', source: { kind: 'typed', command: typedCommand() } },
            );
            console.log(renderPublished(done));
            return 0;
          }
          if (values.file !== undefined && output !== 'expense_report')
            throw new UsageError('--file is the expense report you attached, and only for it');
          const on = `${day}T00:00:00.000Z`;
          const entry: Produced =
            output === 'expense_report'
              ? reportDone(e, on, values.file)
              : { output, ...(values.speaker ? { speakerId: values.speaker } : {}), on };
          const same = (p: Produced): boolean =>
            p.output === entry.output &&
            (p.speakerId ?? '').toLowerCase() === (entry.speakerId ?? '').toLowerCase();
          const before = (e.produced ?? []).find(same);
          if (before) console.log(`Replaces: produced on ${before.on.slice(0, 10)}`);
          console.log(
            `Produced: ${output}${entry.speakerId ? ` (${entry.speakerId})` : ''} on ${day}`,
          );
          if (output === 'expense_report') {
            const earlier = e.handovers?.find((h) => h.output === output)?.replaced ?? [];
            console.log(
              entry.files
                ? `Attached: ${Object.values(entry.files).join(', ')}`
                : 'No file is named as the one attached: it is done with the rows the record has now.',
            );
            if (earlier.length > 0 && values.file === undefined)
              console.log(
                `It was made more than once. If you attached an earlier one, answer no, and name it: --file ${earlier.map((v) => basename(v.files.form)).join(' or --file ')}`,
              );
          }
          if (!(await confirmer.yes('Write it?'))) {
            noTerminal();
            return 0;
          }
          await admin.patch(e._id, (cur) => ({
            produced: [...(cur.produced ?? []).filter((p) => !same(p)), entry],
            // Done: it no longer waits. Its files stay in the event's folder.
            ...(cur.handovers?.some((h) => h.output === entry.output)
              ? { handovers: cur.handovers.filter((h) => h.output !== entry.output) }
              : {}),
          }));
          console.log('Written.');
          return 0;
        }

        case 'handover': {
          const e = await admin.find(eventArg(target));
          const output = values.what;
          if (!output || !isChatOutput(output) || !values.file) return usage();
          if ((output === 'speaker_post') !== (values.speaker !== undefined))
            throw new UsageError('--speaker is given for a speaker_post, and only for one');
          const from = values.image ? sourceOfImage(values.image, process.cwd()) : undefined;
          const h = await app.get(Publications, { strict: false }).handOver(
            await ctxOf(e),
            {
              output,
              text: readFileSync(values.file, 'utf8'),
              ...(values.speaker ? { speakerId: values.speaker } : {}),
              ...(values.image ? { image: values.image } : {}),
              ...(from ? { imageFrom: from } : {}),
            },
            'event handover',
          );
          console.log(
            `${isPublishedOutput(output) ? 'Produced, not published yet' : 'Kept, to read from'}: ${output}\n  ${h.text ?? ''}`,
          );
          if (h.image)
            console.log(
              `  ${h.image}\n  ${h.imageFrom ? imageSourceLine(await ctxOf(await admin.find(e._id)), h.imageFrom) : 'not a slide made here (npm run deck -- slides): the record does not say which deck it is from'}`,
            );
          return 0;
        }

        // ---- import ----------------------------------------------------------------------------
        case 'import': {
          if (!values.file || (!values.title && !values.event) || (values.title && values.event))
            return usage();
          const phase = values.phase as EventPhase | undefined;
          if (phase !== undefined && !(EVENT_PHASES as readonly string[]).includes(phase))
            return usage();
          const existing = values.event ? await admin.find(eventArg(values.event)) : undefined;
          const doc = parseEventDocument(readDocx(readFileSync(values.file)));
          const contacts = await mail.contacts();
          const allSpeakers = await allOf(speakers);
          const allOrgs = await allOf(organisations);
          const plan = planImport(doc, {
            speakers: allSpeakers,
            organisations: allOrgs,
            contacts,
            today: new Date().toISOString().slice(0, 10),
            ownGroupName: 'MongoDB User Group Lisbon',
          });
          console.log(
            `${basename(values.file)}: ${String(plan.proposals.length)} proposals. Read in code: no model is called.`,
          );
          // Before the questions, not after them; applyImport checks again with the day that was accepted.
          if (values.title) {
            const day = plan.proposals
              .flatMap((p) => p.options.flatMap((o) => o.effects))
              .find((x) => x.t === 'day')?.day;
            await admin.refuseDuplicate({
              title: values.title,
              ...(day ? { date: localToUtcIso(day, '12:00', timeZone) } : {}),
            });
          }
          const chosen = await confirmAll(plan.proposals, confirmer);
          const accepted: Effect[] = [];
          const sourceOf = new Map<Effect, { paragraph: number; line: string }>();
          for (const p of plan.proposals) {
            const k = chosen.get(p.key);
            if (k === undefined) continue;
            const option = p.options[k];
            for (const e of option?.effects ?? []) {
              accepted.push(e);
              const src = option?.sources[0];
              if (src) sourceOf.set(e, src);
            }
          }
          // Unanswered is not rejected: without a terminal, the closing-text lines are still only proposals.
          printImportReport(
            confirmer.interactive
              ? { ...plan.report, unplaced: unplacedAfter(plan, chosen) }
              : plan.report,
          );
          if (!confirmer.interactive) {
            noTerminal();
            return 0;
          }
          if (accepted.length === 0) {
            console.log('\nNothing accepted: nothing was written.');
            return 0;
          }
          if (!(await confirmer.yes(`\nWrite the ${String(accepted.length)} accepted value(s)?`))) {
            console.log('Nothing was written.');
            return 0;
          }
          const r = await applyImport(
            accepted,
            existing
              ? { existing }
              : {
                  create: {
                    title: values.title ?? '',
                    ...(phase ? { phase } : {}),
                    notes: `Imported from ${basename(values.file)} on ${new Date().toISOString().slice(0, 10)}.`,
                  },
                },
            {
              admin,
              speakers,
              organisations,
              timeZone,
              now: () => new Date(),
              provenance: { file: basename(values.file), sourceOf: (e) => sourceOf.get(e) },
            },
          );
          console.log(
            `\n${existing ? 'Filled' : 'Created'} event ${r.event._id} "${r.event.title}" (${r.event.phase}).`,
          );
          for (const s of r.created.speakers) console.log(`  created speaker ${s}`);
          for (const o of r.created.organisations) console.log(`  created organisation ${o}`);
          for (const d of r.dropped) console.log(`  dropped: ${d}`);
          for (const k of r.keptExisting) console.log(`  already set, left as it was: ${k}`);
          return 0;
        }

        // ---- set -------------------------------------------------------------------------------
        case 'set': {
          const e = await admin.find(eventArg(target));
          const path = values.field;
          if (!path || (values.value === undefined && !values.clear)) return usage();
          const raw = values.clear ? undefined : values.value;
          const parts = path.split('.');
          const describe = (old: unknown): string =>
            `${path}: ${old === undefined ? '(empty)' : JSON.stringify(old)} -> ${raw === undefined ? '(cleared)' : JSON.stringify(raw)}`;
          let mutate: (ev: Event) => Partial<Event>;
          let old: unknown;
          if (path === 'capacity') {
            old = e.capacity?.value;
            const capacity = raw === undefined ? undefined : organiserCapacity(raw);
            // --clear takes the field off (M8: `undefined` in a patch means "not provided").
            mutate = () => (capacity ? { capacity } : withUnset({}, ['capacity']));
          } else if (
            parts.length === 1 &&
            ['city', 'startTime', 'endTime', 'displayTitle'].includes(path)
          ) {
            old = e[path as 'city'];
            const v = raw;
            if ((path === 'startTime' || path === 'endTime') && typeof v === 'string')
              LocalTimeSchema.parse(v);
            mutate = () => (v === undefined ? withUnset({}, [path]) : { [path]: v });
          } else if (
            parts[0] === 'venue' &&
            parts.length === 2 &&
            ['mode', 'arrivalTime'].includes(parts[1] ?? '')
          ) {
            const f = parts[1] as 'mode' | 'arrivalTime';
            old = e.venue?.[f];
            if (
              f === 'mode' &&
              raw !== undefined &&
              !(VENUE_MODES as readonly string[]).includes(raw)
            )
              throw new UsageError(`venue.mode is one of ${VENUE_MODES.join(', ')}`);
            mutate = (ev) => {
              const venue = { ...(ev.venue ?? { mode: 'tbc' as VenueMode }), [f]: raw };
              if (raw === undefined) Reflect.deleteProperty(venue, f);
              return { venue };
            };
          } else if (parts[0] === 'listing' && parts.length === 2) {
            const f = parts[1] as keyof z.infer<typeof ListingSchema>;
            old = e.listing?.[f];
            const v = raw === undefined ? undefined : LISTING_BOOLEANS.has(f) ? yesNo(raw) : raw;
            mutate = (ev) => {
              const listing = { ...(ev.listing ?? {}), [f]: v };
              if (v === undefined) Reflect.deleteProperty(listing, f);
              return { listing };
            };
          } else if (
            parts[0] === 'speakers' &&
            parts.length === 3 &&
            TALK_FIELDS.has(parts[2] ?? '')
          ) {
            const sid = parts[1] ?? '';
            const f = parts[2] as keyof EventSpeaker;
            const talk = e.speakers?.find((t) => t.speakerId.toLowerCase() === sid.toLowerCase());
            if (!talk)
              throw new UsageError(
                `speaker ${sid} has no talk on this event (add one with intake or import)`,
              );
            old = talk[f];
            const v =
              raw === undefined ? undefined : f === 'durationMinutes' ? positiveInt(raw, f) : raw;
            mutate = (ev) => ({
              speakers: (ev.speakers ?? []).map((t) => {
                if (t.speakerId.toLowerCase() !== sid.toLowerCase()) return t;
                const next = { ...t, [f]: v };
                if (v === undefined) Reflect.deleteProperty(next, f);
                return next;
              }),
            });
          } else throw new UsageError(`unknown field path "${path}"`);
          console.log(describe(old));
          if (!(await confirmer.yes('Write it?'))) {
            noTerminal();
            return 0;
          }
          await admin.patch(e._id, mutate);
          console.log('Written.');
          return 0;
        }

        // ---- co-hosts and notes lines: taken off, never deleted (the ledger keeps them) ------------
        case 'co-host': {
          const e = await admin.find(eventArg(target));
          const id = values.remove;
          if (!id) return usage();
          if (!e.coHostOrganisationIds.includes(id))
            throw new UsageError(`${id} is not a co-host of this event`);
          const names = async (ids: readonly string[]): Promise<string> =>
            (
              await Promise.all(
                ids.map(async (x) => `${(await organisations.findById(x))?.name ?? '?'} (${x})`),
              )
            ).join(', ') || '(none)';
          const next = e.coHostOrganisationIds.filter((x) => x !== id);
          console.log(`co-hosts: ${await names(e.coHostOrganisationIds)}`);
          console.log(`would be: ${await names(next)}`);
          if (!(await confirmer.yes('Write it?'))) {
            noTerminal();
            return 0;
          }
          await admin.patch(e._id, { coHostOrganisationIds: next });
          console.log('Written. The organisation itself is unchanged.');
          return 0;
        }
        case 'notes': {
          const e = await admin.find(eventArg(target));
          const line = values['remove-line']?.trim();
          if (!line) return usage();
          const lines = (e.notes ?? '').split('\n');
          const at = lines.filter((l) => l.trim() === line);
          if (at.length === 0) throw new UsageError(`No line of the notes is exactly "${line}"`);
          const kept = lines.filter((l) => l.trim() !== line);
          console.log(`remove from the notes: ${at.map((l) => JSON.stringify(l)).join(', ')}`);
          console.log(`notes would be:\n${kept.join('\n') || '(empty)'}`);
          if (!(await confirmer.yes('Write it?'))) {
            noTerminal();
            return 0;
          }
          await admin.patch(e._id, { notes: kept.join('\n') });
          console.log('Written.');
          return 0;
        }

        // ---- venue -----------------------------------------------------------------------------
        case 'venue': {
          const e = await admin.find(eventArg(target));
          let orgId = values.organisation ?? e.venueOrganisationId;
          let org = orgId ? await organisations.findById(orgId) : null;
          if (values.organisation && !org)
            throw new UsageError(`No organisation ${values.organisation}`);
          if (!org && values.name) {
            const same = organisationNamed(await allOf(organisations), values.name ?? '');
            if (same) {
              org = same;
              orgId = same._id;
              console.log(
                `Organisation "${same.name}" (${same._id}) already exists: it will be the venue.`,
              );
            } else if (
              await confirmer.yes(
                `Add a new venue organisation "${values.name}"${values.address ? `, address "${values.address}"` : ''}?`,
              )
            ) {
              org = await organisations.insert({
                name: values.name,
                kind: 'venue',
                contacts: [],
                history: [],
                ...(values.address ? { address: values.address } : {}),
              });
              orgId = org._id;
              console.log(`Created organisation ${org._id}.`);
            } else {
              noTerminal();
              return 0;
            }
          }
          if (org && values.address && org.address !== values.address) {
            if (
              await confirmer.yes(
                `Set the address of "${org.name}" (all its events): ${org.address ? `"${org.address}"` : '(empty)'} -> "${values.address}"?`,
              )
            ) {
              await organisations.updateWithRetry(org._id, () => ({ address: values.address }));
              console.log('Address written on the organisation.');
            }
          }
          const mode = values.mode as VenueMode | undefined;
          if (mode !== undefined && !(VENUE_MODES as readonly string[]).includes(mode))
            throw new UsageError(`--mode is one of ${VENUE_MODES.join(', ')}`);
          if (values.arrival) LocalTimeSchema.parse(values.arrival);
          const capacity = values.capacity ? organiserCapacity(values.capacity) : undefined;
          const changes: string[] = [];
          if (orgId && orgId !== e.venueOrganisationId)
            changes.push(`venue organisation -> ${org?.name ?? orgId}`);
          if (mode) changes.push(`mode -> ${mode}`);
          else if (orgId && !e.venue) changes.push('mode -> physical');
          if (values.arrival) changes.push(`arrival -> ${values.arrival}`);
          if (capacity !== undefined)
            changes.push(
              `capacity ${String(e.capacity?.value ?? '(empty)')} -> ${String(capacity.value)} ${describeSource(capacity.source)}`,
            );
          if (changes.length === 0) {
            console.log('Nothing to change on the event.');
            return 0;
          }
          for (const c of changes) console.log(`  ${c}`);
          if (!(await confirmer.yes('Write these to the event?'))) {
            noTerminal();
            return 0;
          }
          await admin.patch(e._id, (ev) => ({
            ...(orgId ? { venueOrganisationId: orgId } : {}),
            venue: {
              ...(ev.venue ?? {}),
              mode: mode ?? ev.venue?.mode ?? (orgId ? 'physical' : 'tbc'),
              ...(values.arrival ? { arrivalTime: values.arrival } : {}),
            },
            ...(capacity !== undefined ? { capacity } : {}),
          }));
          console.log('Written.');
          return 0;
        }

        // ---- intake (model) ------------------------------------------------------------------------
        case 'intake': {
          const e = await admin.find(eventArg(values.event));
          const pasted = values.file ? readFileSync(values.file, 'utf8') : readFileSync(0, 'utf8');
          if (pasted.trim() === '')
            throw new UsageError('no text: paste it on stdin, or give --file');
          const given = values.kind;
          if (given !== undefined && given !== 'speaker' && given !== 'venue') return usage();
          let kind: IntakeKind | undefined = given;
          if (!kind) {
            const inferred = inferIntakeKind(pasted);
            kind = inferred.kind;
            console.log(`Kind: ${kind} (inferred, ${inferred.why}). Override with --kind.`);
          } else console.log(`Kind: ${kind} (given).`);
          const call = app.get<StructuredCall>(STRUCTURED_CALL, { strict: false });
          if (kind === 'speaker') await intakeSpeaker(e, pasted, call);
          else await intakeVenue(e, pasted, call);
          noTerminal();
          return 0;
        }

        // ---- suggest (model) -----------------------------------------------------------------------
        case 'suggest': {
          const e = await admin.find(eventArg(target));
          const linked = await mail.linkedMail(e._id);
          console.log(
            `${e.title}: ${String(linked.length)} linked message(s). Only these are read.`,
          );
          if (linked.length === 0) return 0;
          const venue = e.venueOrganisationId
            ? await organisations.findById(e.venueOrganisationId)
            : null;
          const call = app.get<StructuredCall>(STRUCTURED_CALL, { strict: false });
          const r = await suggestFromMail(call, linked, recordedValues(e, venue));
          const where = (m: { subject: string; receivedAt: string; id: string }): string =>
            `${m.receivedAt.slice(0, 10)} "${m.subject}" (${m.id})`;
          for (const d of r.disagreements) {
            // A recorded capacity with no source (or only the planner's estimate) is not evidence against a sentence
            // in the venue's own mail: the organiser may replace it, confirmed. Everything else is reported only.
            const replaceable =
              d.field === 'capacity' &&
              (e.capacity?.source === undefined || e.capacity.source.kind === 'planner_brief');
            console.log(
              `\nDISAGREES: ${d.field}: the record has ${d.recorded}${d.field === 'capacity' ? ` ${describeSource(e.capacity?.source)}` : ''}, the mail says ${String(d.value)}\n    ${where(d.mail)}\n    "${d.sentence}"`,
            );
            if (!replaceable) {
              console.log('    reported, not written');
              continue;
            }
            if (await confirmer.yes('    replace it with the value the mail states?'))
              await applySuggestion(e._id, d);
          }
          for (const u of r.unreadable)
            console.log(
              `\nNot a value (reported): ${u.field} "${u.span}"\n    ${where(u.mail)}\n    "${u.sentence}"`,
            );
          for (const x of r.refused)
            console.log(`\nRefused (not verbatim, dropped): ${x.field}: ${x.reason}`);
          if (r.proposals.length === 0) console.log('\nNo values for empty fields.');
          for (const p of r.proposals) {
            console.log(
              `\n${p.field}: ${String(p.value)}${String(p.value) !== p.span ? `  (from "${p.span}")` : ''}\n    ${where(p.mail)}\n    "${p.sentence}"`,
            );
            if (!(await confirmer.yes('    accept?'))) continue;
            await applySuggestion(e._id, p);
          }
          noTerminal();
          return 0;
        }

        // ---- photo, deck ---------------------------------------------------------------------------
        case 'photo':
        case 'deck': {
          const e = await admin.find(eventArg(values.event));
          const sid = values.speaker;
          if (!values.file || (command === 'photo' && !values.source?.trim())) return usage();
          if (command === 'deck' && !sid) return usage();
          if (sid && !e.speakers?.some((t) => t.speakerId.toLowerCase() === sid.toLowerCase()))
            throw new UsageError(`speaker ${sid} has no talk on this event`);
          const at = new Date().toISOString();
          if (command === 'photo') {
            const f = storePhoto(e._id, sid ?? 'event', values.file);
            const photo = {
              path: f.path,
              ...(f.original ? { original: f.original } : {}),
              addedAt: at,
              source: values.source?.trim() ?? '',
            };
            if (sid)
              await admin.patch(e._id, (ev) => ({
                speakers: (ev.speakers ?? []).map((t) =>
                  t.speakerId.toLowerCase() === sid.toLowerCase() ? { ...t, photo } : t,
                ),
              }));
            else await admin.patch(e._id, (ev) => ({ photos: [...(ev.photos ?? []), photo] }));
            console.log(
              `Stored ${sid ? "the speaker's" : 'an event'} photo at ${f.path}${f.original ? ` (converted from HEIC; the original is kept at ${f.original})` : ''}.`,
            );
          } else {
            if (!sid) return usage();
            const f = storeSpeakerDeck(e._id, sid, values.file);
            await admin.patch(e._id, (ev) => ({
              speakers: (ev.speakers ?? []).map((t) =>
                t.speakerId.toLowerCase() === sid.toLowerCase()
                  ? { ...t, deck: { path: f.path, addedAt: at } }
                  : t,
              ),
            }));
            console.log(`Stored deck at ${f.path}.`);
          }
          return 0;
        }

        // ---- run of show ---------------------------------------------------------------------------
        case 'run-of-show': {
          const e = await admin.find(eventArg(target));
          const ros = e.runOfShow ?? [];
          const ctx = await ctxOf(e);
          const print = (list: RunOfShowItem[]): void => {
            if (list.length === 0) console.log('  (empty)');
            list.forEach((r, i) => {
              console.log(`  ${String(i + 1)}. ${segmentLine(ctx, r)}`);
            });
          };
          const pos = (v: string | undefined, max: number): number => {
            const n = positiveInt(v ?? '', 'position');
            if (n > max)
              throw new UsageError(`position ${String(n)} is past the end (${String(max)})`);
            return n - 1;
          };
          let next: RunOfShowItem[];
          switch (sub ?? 'list') {
            case 'list':
              print(ros);
              return 0;
            case 'add': {
              const kind = values.kind as RunOfShowKind | undefined;
              if (!kind || !(RUN_OF_SHOW_KINDS as readonly string[]).includes(kind)) return usage();
              const presenter = presenterRef();
              const item: RunOfShowItem = {
                kind,
                ...(values.speaker ? { speakerId: values.speaker } : {}),
                ...(values['co-speaker'] ? { coSpeakerIds: values['co-speaker'] } : {}),
                ...(presenter ? { presenter } : {}),
                runBy: runnerRef(),
                ...(values.notes ? { notes: values.notes } : {}),
              };
              if (item.coSpeakerIds && kind !== 'speaker')
                throw new UsageError('--co-speaker is for a speaker segment');
              onThisEvent(e, segmentSpeakers(item));
              if (kind === 'speaker' && !item.speakerId)
                throw new UsageError('a speaker segment needs --speaker');
              const at = values.at ? pos(values.at, ros.length + 1) : ros.length;
              next = [...ros.slice(0, at), item, ...ros.slice(at)];
              break;
            }
            case 'reorder': {
              const from = pos(values.from, ros.length);
              const to = pos(values.to, ros.length);
              next = [...ros];
              const [moved] = next.splice(from, 1);
              if (moved) next.splice(to, 0, moved);
              break;
            }
            case 'speakers': {
              const at = pos(values.at, ros.length);
              if (ros[at]?.kind !== 'speaker')
                throw new UsageError(`segment ${String(at + 1)} is not a speaker segment`);
              if (!values.speaker) return usage();
              const ids = [values.speaker, ...(values['co-speaker'] ?? [])];
              onThisEvent(e, ids);
              next = ros.map((r, i) => (i === at ? withSpeakers(r, ids) : r));
              break;
            }
            case 'assign': {
              const at = pos(values.at, ros.length);
              next = ros.map((r, i) => (i === at ? { ...r, runBy: runnerRef() } : r));
              break;
            }
            case 'remove': {
              const at = pos(values.at, ros.length);
              next = ros.filter((_, i) => i !== at);
              break;
            }
            default:
              return usage();
          }
          console.log('Now:');
          print(ros);
          console.log('Would become:');
          print(next);
          if (!(await confirmer.yes('Write it?'))) {
            noTerminal();
            return 0;
          }
          await admin.patch(e._id, { runOfShow: next });
          console.log('Written.');
          return 0;
        }

        // ---- outcome -------------------------------------------------------------------------------
        case 'outcome': {
          const e = await admin.find(eventArg(target));
          if (
            values.attendance === undefined ||
            values['went-well'] === undefined ||
            values['went-badly'] === undefined
          )
            return usage();
          const outcome = {
            attendance: nonNegativeInt(values.attendance, 'attendance'),
            wentWell: values['went-well'],
            wentBadly: values['went-badly'],
          };
          if (e.outcome) console.log(`Replaces: ${JSON.stringify(e.outcome)}`);
          console.log(`Outcome: ${JSON.stringify(outcome)}`);
          if (!(await confirmer.yes('Write it?'))) {
            noTerminal();
            return 0;
          }
          await admin.patch(e._id, { outcome });
          console.log('Written.');
          return 0;
        }
        // ---- receipts (model) and the expense report ------------------------------------------------
        case 'receipts': {
          const e = await admin.find(eventArg(target));
          if (!values.dir) return usage();
          const call = app.get<StructuredCall>(STRUCTURED_CALL, { strict: false });
          return await receiptsCommand(e, values.dir, values['date-order'], call, { admin });
        }
        case 'expense': {
          const e = await admin.find(eventArg(target));
          if (sub === 'produce') {
            const ctx = await ctxOf(e);
            return await produceReportCommand(
              reportInputOf(ctx, config, new Date(), process.cwd()),
              values.check
                ? undefined
                : (files) =>
                    app
                      .get(Publications, { strict: false })
                      .handOverReport(ctx, files, 'event expense produce'),
            );
          }
          return await expenseCommand(
            e,
            {
              sub,
              date: values.date,
              merchant: values.merchant,
              description: values.description,
              amount: values.amount,
              category: values.category,
              currency: values.currency,
              at: values.at,
              form: values.form,
              field: values.field,
              value: values.value,
              noReceiptReason: values['no-receipt-reason'],
            },
            { admin, inbox: inboxOwners(await new MongoProposalsRepository(db).list()) },
          );
        }
        default:
          return usage();
      }
    } catch (err) {
      if (err instanceof ExpenseUsageError) throw new UsageError(err.message);
      throw err;
    } finally {
      confirmer.close();
    }

    // ---- helpers that need the app ----------------------------------------------------------------

    async function intakeSpeaker(e: Event, pasted: string, call: StructuredCall): Promise<void> {
      const r = await extractSpeaker(call, pasted);
      const v = r.value;
      const show = (label: string, val: string | null): void => {
        console.log(`  ${label}: ${val === null ? '(not in the text)' : `"${val}"`}`);
        if (val !== null) console.log(`      from: "${contextLine(val, r.text)}"`);
      };
      console.log('\nFound (every value is a verbatim span of the text):');
      for (const [k, val] of Object.entries(v)) show(k, val);

      // Who.
      let sid = values.speaker;
      if (sid && !(await speakers.findById(sid))) throw new UsageError(`No speaker ${sid}`);
      if (!sid && v.name) {
        const same = (await allOf(speakers)).filter(
          (s) => foldName(s.name) === foldName(v.name ?? ''),
        );
        if (same.length === 1 && same[0]) {
          if (await confirmer.yes(`\nThis is the stored speaker ${same[0].name} (${same[0]._id})?`))
            sid = same[0]._id;
        } else if (same.length === 0) {
          if (
            await confirmer.yes(
              `\nNot a stored speaker. Add the person "${v.name}"${v.linkedin ? ` with LinkedIn ${v.linkedin}` : ''}?`,
            )
          ) {
            const created = await createSpeakerFromName(speakers, v.name, v.linkedin ?? undefined);
            sid = created._id;
            console.log(`Created speaker ${created._id}.`);
          }
        } else
          console.log(
            `\n${String(same.length)} stored speakers are called "${v.name}": give --speaker.`,
          );
      }
      if (!sid) {
        console.log('\nNo speaker: nothing written. Give --speaker, or confirm the person.');
        return;
      }
      const speaker = await speakers.findById(sid);
      if (v.linkedin && speaker && speaker.handles.linkedin === undefined)
        if (await confirmer.yes(`LinkedIn ${v.linkedin} onto the speaker (they have none)?`))
          await speakers.updateWithRetry(sid, (s) => ({
            handles: { ...s.handles, linkedin: v.linkedin ?? undefined },
          }));
      if (v.linkedin && speaker?.handles.linkedin && speaker.handles.linkedin !== v.linkedin)
        console.log(
          `LinkedIn differs from the stored one (${speaker.handles.linkedin}): not changed.`,
        );

      const talk = e.speakers?.find((t) => t.speakerId.toLowerCase() === sid.toLowerCase());
      const fields: [keyof EventSpeaker, string | number | undefined][] = [
        ['affiliation', v.affiliation ?? undefined],
        ['language', v.language ?? undefined],
        ['title', v.title ?? undefined],
        ['abstract', v.abstract ?? undefined],
        ['aboutTheAuthor', v.about_the_author ?? undefined],
        ['durationMinutes', leadingNumber(v.duration)],
      ];
      const accepted: Partial<EventSpeaker> = {};
      for (const [f, val] of fields) {
        if (val === undefined) continue;
        const had = talk?.[f];
        if (had === val) continue;
        const q =
          had === undefined
            ? `${f} -> ${JSON.stringify(val)}?`
            : `${f}: REPLACE ${JSON.stringify(had)} with ${JSON.stringify(val)}?`;
        if (await confirmer.yes(q)) Object.assign(accepted, { [f]: val });
      }
      if (Object.keys(accepted).length === 0 && talk) return;
      // Each accepted value's source is the pasted span it was read from.
      const spanOf: Partial<Record<keyof EventSpeaker, string | null>> = {
        affiliation: v.affiliation,
        language: v.language,
        title: v.title,
        abstract: v.abstract,
        aboutTheAuthor: v.about_the_author,
        durationMinutes: v.duration,
      };
      const byPath: Record<string, WriteSource> = {};
      for (const f of Object.keys(accepted) as (keyof EventSpeaker)[]) {
        const span = spanOf[f];
        if (span) byPath[`speakers.${sid.toLowerCase()}.${f}`] = { kind: 'paste', quote: span };
      }
      await declareWrite(
        { via: 'typed', source: { kind: 'typed', command: typedCommand() }, byPath },
        () =>
          admin.patch(e._id, (ev) => {
            const list = ev.speakers ?? [];
            const exists = list.some((t) => t.speakerId.toLowerCase() === sid.toLowerCase());
            return {
              speakers: exists
                ? list.map((t) =>
                    t.speakerId.toLowerCase() === sid.toLowerCase() ? { ...t, ...accepted } : t,
                  )
                : [...list, { speakerId: sid, ...accepted }],
            };
          }),
      );
      console.log('Written to the event.');
    }

    async function intakeVenue(e: Event, pasted: string, call: StructuredCall): Promise<void> {
      const r = await extractVenue(call, pasted);
      const v = r.value;
      console.log('\nFound (every value is a verbatim span of the text):');
      for (const [k, val] of Object.entries(v)) {
        console.log(`  ${k}: ${val === null ? '(not in the text)' : `"${val}"`}`);
        if (val !== null) console.log(`      from: "${contextLine(val, r.text)}"`);
      }
      let org = e.venueOrganisationId ? await organisations.findById(e.venueOrganisationId) : null;
      if (!org && v.venue_name) {
        const same = organisationNamed(await allOf(organisations), v.venue_name);
        if (
          same &&
          (await confirmer.yes(`Venue: the stored organisation ${same.name} (${same._id})?`))
        )
          org = same;
        else if (!same && (await confirmer.yes(`Add a new venue organisation "${v.venue_name}"?`)))
          org = await fromPaste(v.venue_name, () =>
            organisations.insert({
              name: v.venue_name ?? '',
              kind: 'venue',
              contacts: [],
              history: [],
            }),
          );
        if (org) {
          const orgId = org._id;
          await fromPaste(v.venue_name, () =>
            admin.patch(e._id, (ev) => ({
              venueOrganisationId: orgId,
              venue: { ...(ev.venue ?? {}), mode: 'physical' as const },
            })),
          );
        }
      }
      if (org && v.address && org.address !== v.address) {
        const q = org.address
          ? `Address of ${org.name}: REPLACE "${org.address}" with "${v.address}"?`
          : `Address of ${org.name} -> "${v.address}"?`;
        if (await confirmer.yes(q))
          await organisations.updateWithRetry(org._id, () => ({ address: v.address ?? undefined }));
      }
      const capacity = leadingNumber(v.capacity);
      if (capacity !== undefined && v.capacity && capacity !== e.capacity?.value)
        if (
          await confirmer.yes(
            `capacity ${String(e.capacity?.value ?? '(empty)')} -> ${String(capacity)} (from the pasted "${v.capacity}")?`,
          )
        )
          await fromPaste(v.capacity, () =>
            admin.patch(e._id, {
              capacity: { value: capacity, source: { kind: 'paste', quote: v.capacity ?? '' } },
            }),
          );
      if (v.city && v.city !== e.city)
        if (await confirmer.yes(`city ${e.city ?? '(empty)'} -> "${v.city}"?`))
          await fromPaste(v.city, () => admin.patch(e._id, { city: v.city ?? undefined }));
      if (v.contact_name)
        console.log(
          `Contact named: "${v.contact_name}". Contacts are added by address (inbox), not here.`,
        );
    }

    /** A value read from pasted text: its source is the span, as pasted. */
    async function fromPaste<T>(
      span: string | null | undefined,
      write: () => Promise<T>,
    ): Promise<T> {
      return await declareWrite(
        {
          via: 'typed',
          source: span
            ? { kind: 'paste', quote: span }
            : { kind: 'typed', command: typedCommand() },
        },
        write,
      );
    }

    /** A value read from a linked mail: its source is the message and the sentence, recorded field by field. */
    async function applySuggestion(eventId: string, p: SuggestionView): Promise<void> {
      await declareWrite(
        { via: 'typed', source: { kind: 'mail', messageId: p.mail.id, quote: p.sentence } },
        () => applySuggestionWrite(eventId, p),
      );
    }

    async function applySuggestionWrite(eventId: string, p: SuggestionView): Promise<void> {
      const { field, value } = p;
      if (value === undefined) return;
      const ev = await admin.find(eventId);
      switch (field) {
        case 'city':
          await admin.patch(eventId, { city: String(value) });
          return;
        case 'start_time':
          await admin.patch(eventId, { startTime: String(value) });
          return;
        case 'end_time':
          await admin.patch(eventId, { endTime: String(value) });
          return;
        case 'capacity':
          await admin.patch(eventId, {
            capacity: {
              value: Number(value),
              source: { kind: 'mail', messageId: p.mail.id, quote: p.sentence },
            },
          });
          return;
        case 'arrival_time':
          await admin.patch(eventId, (e) => ({
            venue: { ...(e.venue ?? { mode: 'tbc' as const }), arrivalTime: String(value) },
          }));
          return;
        case 'venue_address': {
          if (!ev.venueOrganisationId) {
            console.log(
              '    no venue organisation on the event: set one with "event venue" first. Not written.',
            );
            return;
          }
          await organisations.updateWithRetry(ev.venueOrganisationId, () => ({
            address: String(value),
          }));
          return;
        }
        case 'venue_name':
          console.log('    a venue name is set with "event venue --name". Not written.');
          return;
      }
    }

    function onThisEvent(e: Event, ids: string[]): void {
      const lower = ids.map((id) => id.toLowerCase());
      if (new Set(lower).size !== lower.length) throw new UsageError('a speaker is given twice');
      for (const id of lower)
        if (!e.speakers?.some((t) => t.speakerId.toLowerCase() === id))
          throw new UsageError(`speaker ${id} has no talk on this event`);
    }

    function presenterRef(): PersonRef | undefined {
      if (values['presenter-speaker']) return { speakerId: values['presenter-speaker'] };
      if (values['presenter-contact']) return { contactId: values['presenter-contact'] };
      if (values['presenter-name']) return { name: values['presenter-name'] };
      return undefined;
    }

    function runnerRef(): RunnerRef {
      if (values['run-by-contact']) return { contactId: values['run-by-contact'] };
      if (values['run-by-me']) return { organiser: true };
      if (values['run-by-name']) {
        console.log(
          `"${values['run-by-name']}" is free text: add them as a contact and use --run-by-contact when you can.`,
        );
        return { name: values['run-by-name'] };
      }
      throw new UsageError(
        '--run-by-contact <id>, --run-by-me (the organiser, from config) or --run-by-name "..." is required',
      );
    }
  },
  (err) => {
    if (
      err instanceof UsageError ||
      err instanceof EventAdminError ||
      err instanceof MaterialError ||
      err instanceof PublicationError
    ) {
      console.error(err.message);
      return 1;
    }
    if (err instanceof Error && err.name === 'ZodError') {
      console.error(err.message);
      return 1;
    }
    return undefined;
  },
);

function printImportReport(r: ReturnType<typeof planImport>['report']): void {
  console.log('\n==== What the document could not place ====');
  if (r.unplaced.length === 0)
    console.log('  Every line of the document found a place in the record.');
  for (const u of r.unplaced)
    console.log(`  paragraph ${String(u.paragraph + 1)}: "${u.line}"\n      ${u.reason}`);
  console.log('\n==== What the document refers to and does not contain ====');
  if (r.absent.length === 0) console.log('  (nothing)');
  for (const a of r.absent) console.log(`  - ${a}`);
  console.log('\n==== People named only as text (add them as contacts) ====');
  if (r.freeTextPeople.length === 0) console.log('  (nobody)');
  for (const p of r.freeTextPeople) console.log(`  - "${p.name}": ${p.where}`);
  console.log(
    `\n(${String(r.structure.length)} lines read as structure: headings, separators, section labels.)`,
  );
}

async function allOf<T extends { _id: string }>(repo: {
  findMany(o: { limit: number; after?: string }): Promise<{ items: T[]; nextCursor?: string }>;
}): Promise<T[]> {
  const out: T[] = [];
  let after: string | undefined;
  do {
    const page = await repo.findMany({ limit: 200, ...(after ? { after } : {}) });
    out.push(...page.items);
    after = page.nextCursor;
  } while (after);
  return out;
}

/** A capacity the organiser types: its source is them, in their own words when --source gives them. */
function organiserCapacity(raw: string): Capacity {
  const note = values.source?.trim();
  return {
    value: positiveInt(raw, 'capacity'),
    source: { kind: 'organiser', ...(note ? { note } : {}) },
  };
}

function positiveInt(v: string, what: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0)
    throw new UsageError(`${what} must be a positive whole number`);
  return n;
}

function nonNegativeInt(v: string, what: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`${what} must be a whole number`);
  return n;
}

function yesNo(v: string): boolean {
  if (/^(y|yes|true)$/i.test(v)) return true;
  if (/^(n|no|false)$/i.test(v)) return false;
  throw new UsageError('this field is yes or no');
}
