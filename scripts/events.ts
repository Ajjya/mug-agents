import { parseArgs } from 'node:util';
import { EVENT_PHASES, type EventPhase } from '../src/domain/event.schema.js';
import { isEntityId } from '../src/domain/common.js';
import { allPages } from '../src/agents/planner/plan-persistence.js';
import type { Organisation } from '../src/domain/organisation.schema.js';
import { LogoImageError, prepareLogo } from '../src/events/logo-image.js';
import { logoFor } from '../src/domain/organisation-logo.js';
import { MaterialError } from '../src/events/material.js';
import { EventAdmin, EventAdminError } from '../src/events/event-admin.js';
import { OrganisationAdmin, unreferenced } from '../src/events/organisation-admin.js';
import {
  SPEAKERS_REPOSITORY,
  type SpeakersRepository,
} from '../src/repositories/speakers.repository.js';
import type { Db } from 'mongodb';
import { MONGO_DB } from '../src/mongo/tokens.js';
import { organisationReferences } from '../src/repositories/organisation-references.js';
import {
  ORGANISATIONS_REPOSITORY,
  type OrganisationsRepository,
} from '../src/repositories/organisations.repository.js';
import { OrganisationInUseError, takeOutUnreferencedOrganisation } from './organisation-remove.js';
import { Confirmer } from './event-confirm.js';
import { EVENTS_REPOSITORY, type EventsRepository } from '../src/repositories/events.repository.js';
import { runCli } from './cli.js';
import { renderStaged, stageFile, stagedFiles, sweepStaged } from '../src/events/staging.js';
import { MongoProposalsRepository } from '../src/intake/proposals.repository.js';
import { readFileSync } from 'node:fs';
import {
  aspectRatio,
  fill,
  isRoughlySquare,
  proposeBackground,
  sizeOnSlide,
  squareWarning,
  storeLogoVersion,
} from '../src/intake/logo.js';

const USAGE = `Usage: npm run events -- <command> [options]

  list                          every event: id, phase, date, title, aliases, external ids
  add --title "..." --date <ISO> [--phase <phase>] [--venue <orgId>] [--co-host <orgId>]... [--notes "..."]
                                a new event (phase defaults to planning). --venue and --co-host take ids of
                                organisations already stored, and are refused otherwise. Add aliases with "identify"
  identify <id> [--alias "..."]... [--remove-alias "..."]... [--external-id <token>]... [--remove-external-id <token>]...
                                what identifies the event in mail, for "inbox relink". An alias is matched in the
                                SUBJECT as a whole substring, case ignored, runs of whitespace collapsed; an external
                                id (a Luma evt-... id, a monday.com pulse id) as a bare token in the BODY. Each must be
                                at least 8 characters, and none may be on two events: one refused value refuses
                                the whole write. An alias that matches nothing yet is fine (relink reports it)
  organisations                 every organisation: id, kind, name, aliases
  organisation-identify <orgId> [--alias "..."]... [--remove-alias "..."]...
                                other names you write for an organisation ("Lisbon JUG" for "Java User Group
                                Lisbon"). At least 5 characters (an event alias needs 8), and never another
                                organisation's name or alias; one refused value refuses the whole write. Matched as a
                                whole name, accents and case ignored, by import, intake and the Telegram intake
  organisation-logo <orgId> --file <svg|pdf|png|jpg> [--for light|dark]
                                its logo, for the opening slide of an event it co-hosts. An SVG or a one-page PDF is
                                drawn to a transparent PNG, and kept. It has two versions, by the background each is
                                for. Without --for nothing is stored: it says what the file measures and which one it
                                looks like. Again: replaces that version (the earlier file stays)
  organisation-remove <orgId>   removes an organisation ONLY if nothing refers to it: no event (venue, co-host), no
                                contact, no linked mail, no open note. Otherwise refused, naming what refers to it.
                                The ledger keeps the whole organisation as it was. Asks first
  unreferenced                  organisations and speakers no event refers to (venue, co-host, talk, run of show),
                                newest first. Listed, never removed: a seeded venue or speaker can rightly be here.
                                Then the staged files: sent, not on the record, and when each is removed
  staging-sweep                 the daily run's step, now: removes the staged photos and logos that are due, and a
                                second copy of one already on the record. Never a receipt
  cancel <id> --reason "..."    phase -> cancelled, the reason appended to its notes. Not a delete: nothing that
                                refers to the event changes, and linking ignores it from then on`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    title: { type: 'string' },
    date: { type: 'string' },
    phase: { type: 'string' },
    notes: { type: 'string' },
    venue: { type: 'string' },
    'co-host': { type: 'string', multiple: true },
    alias: { type: 'string', multiple: true },
    'remove-alias': { type: 'string', multiple: true },
    'external-id': { type: 'string', multiple: true },
    'remove-external-id': { type: 'string', multiple: true },
    reason: { type: 'string' },
    file: { type: 'string' },
    for: { type: 'string' },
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
    const admin = new EventAdmin(
      app.get<EventsRepository>(EVENTS_REPOSITORY, { strict: false }),
      config.EVENT_TIME_ZONE,
    );
    const orgsRepo = app.get<OrganisationsRepository>(ORGANISATIONS_REPOSITORY, { strict: false });
    const orgAdmin = new OrganisationAdmin(orgsRepo);
    const printOrg = (o: Organisation): void => {
      console.log(`${o._id}  ${o.kind.padEnd(10)}  ${o.name}`);
      for (const a of o.aliases ?? []) console.log(`    alias        "${a}"`);
    };
    switch (command) {
      case 'organisations': {
        for (const o of await orgAdmin.list()) printOrg(o);
        return 0;
      }
      case 'organisation-identify': {
        if (!target) return usage();
        printOrg(
          await orgAdmin.editAliases(target, {
            ...(values.alias ? { add: values.alias } : {}),
            ...(values['remove-alias'] ? { remove: values['remove-alias'] } : {}),
          }),
        );
        return 0;
      }
      case 'organisation-logo': {
        if (!target || !isEntityId(target) || !values.file) return usage();
        const org = await orgsRepo.findById(target);
        if (!org) {
          console.error(`No organisation ${target}: nothing was stored.`);
          return 1;
        }
        const background = values.for;
        if (background !== undefined && background !== 'light' && background !== 'dark')
          return usage();
        const bytes = readFileSync(values.file);
        const { source, image, width, height, ink, liveText } = await prepareLogo(bytes);
        const vector = source === 'svg' || source === 'pdf';
        const ratio = aspectRatio({ width, height });
        printOrg(org);
        console.log(
          `    ${source.toUpperCase()}${vector ? ', drawn to a PNG' : ''}: ${String(width)} x ${String(height)} pixels, ${ratio.toFixed(2)} : 1`,
        );
        console.log(
          isRoughlySquare(ratio)
            ? squareWarning(ratio)
            : `On the slide: ${sizeOnSlide(ratio)}: ${fill(ratio)}.`,
        );
        if (liveText)
          console.log(
            "Its lettering is text, not outlines: drawn with this Mac's fonts, it may not be the brand's.",
          );
        console.log(proposeBackground(ink ?? {}).why);
        if (!background) {
          console.log(
            'Nothing was stored. Say which background it is for: the same command with --for light, or --for dark.',
          );
          return 1;
        }
        const root = process.cwd();
        const { patch, putBack } = storeLogoVersion(
          org._id,
          background,
          {
            file: stageFile('logo', image, source === 'jpeg' ? 'jpg' : 'png', { root }),
            ...(vector ? { original: stageFile('logo', bytes, source, { root }) } : {}),
            width,
            height,
          },
          { root, now: new Date() },
        );
        await orgsRepo.updateById(org._id, patch, org.version).catch((err: unknown) => {
          putBack();
          throw err;
        });
        console.log(`    for ${background} backgrounds: ${logoFor(patch, background)?.path ?? ''}`);
        return 0;
      }
      case 'organisation-remove': {
        if (!target || !isEntityId(target)) return usage();
        const db = app.get<Db>(MONGO_DB, { strict: false });
        const org = await orgsRepo.findById(target);
        if (!org) {
          console.error(`No organisation ${target}.`);
          return 1;
        }
        printOrg(org);
        const refs = await organisationReferences(db, target);
        if (refs.length > 0) {
          console.error(`Refused, nothing removed. Still referred to by:`);
          for (const r of refs) console.error(`  ${r.what}`);
          return 1;
        }
        console.log('Nothing refers to it.');
        const confirmer = new Confirmer();
        const yes = await confirmer.yes('Remove it?');
        confirmer.close();
        if (!yes) {
          if (!confirmer.interactive)
            console.log('\nNo terminal to confirm at: nothing was removed.');
          return 0;
        }
        try {
          await takeOutUnreferencedOrganisation(db, target, org.version);
        } catch (err) {
          if (!(err instanceof OrganisationInUseError)) throw err;
          console.error(`Refused, nothing removed: ${err.message}`);
          return 1;
        }
        console.log('Removed. The ledger keeps it as it was.');
        return 0;
      }
      case 'unreferenced': {
        const speakers = app.get<SpeakersRepository>(SPEAKERS_REPOSITORY, { strict: false });
        const r = unreferenced(
          await admin.list(),
          await orgAdmin.list(),
          await allPages((after) => speakers.findMany({ limit: 200, ...(after ? { after } : {}) })),
        );
        console.log(`Organisations no event refers to (${String(r.organisations.length)}):`);
        for (const o of r.organisations)
          console.log(`  ${o._id}  ${o.createdAt.slice(0, 10)}  ${o.kind.padEnd(10)}  ${o.name}`);
        console.log(`Speakers no event refers to (${String(r.speakers.length)}):`);
        for (const { speaker: sp, pipeline } of r.speakers)
          console.log(
            `  ${sp._id}  ${sp.createdAt.slice(0, 10)}  ${sp.name}${pipeline.length > 0 ? `  (pipeline: ${pipeline.join('; ')})` : ''}`,
          );
        const now = new Date();
        const staged = stagedFiles(
          await new MongoProposalsRepository(app.get<Db>(MONGO_DB, { strict: false })).list(),
          { root: process.cwd(), now },
        );
        for (const l of renderStaged(staged, now)) console.log(l);
        return 0;
      }
      case 'staging-sweep': {
        const proposals = new MongoProposalsRepository(app.get<Db>(MONGO_DB, { strict: false }));
        const r = sweepStaged(await proposals.list(), { root: process.cwd(), now: new Date() });
        for (const l of r.lines) console.log(l);
        return 0;
      }
      case 'list': {
        for (const e of await admin.list()) {
          console.log(`${e._id}  ${e.phase.padEnd(15)}  ${e.date ?? '(no date)'}  ${e.title}`);
          for (const a of e.aliases ?? []) console.log(`    alias        "${a}"`);
          for (const x of e.externalIds ?? []) console.log(`    external id  ${x}`);
        }
        return 0;
      }
      case 'add': {
        if (!values.title || !values.date) return usage();
        const phase = (values.phase ?? 'planning') as EventPhase;
        if (!(EVENT_PHASES as readonly string[]).includes(phase)) return usage();
        const orgs = orgsRepo;
        const coHosts = values['co-host'] ?? [];
        for (const id of [...(values.venue ? [values.venue] : []), ...coHosts]) {
          const org = isEntityId(id) ? await orgs.findById(id) : null;
          if (!org) {
            console.error(`No organisation ${id}: nothing was created.`);
            return 1;
          }
        }
        const e = await admin.create({
          title: values.title,
          phase,
          date: values.date,
          ...(values.venue ? { venueOrganisationId: values.venue } : {}),
          coHostOrganisationIds: coHosts,
          agenda: [],
          ...(values.notes ? { notes: values.notes } : {}),
        });
        console.log(`Created ${e._id}  ${e.phase}  ${e.date ?? ''}  ${e.title}`);
        return 0;
      }
      case 'identify': {
        if (!target) return usage();
        const e = await admin.editIdentifiers(target, {
          ...(values.alias ? { addAliases: values.alias } : {}),
          ...(values['remove-alias'] ? { removeAliases: values['remove-alias'] } : {}),
          ...(values['external-id'] ? { addExternalIds: values['external-id'] } : {}),
          ...(values['remove-external-id']
            ? { removeExternalIds: values['remove-external-id'] }
            : {}),
        });
        console.log(`${e._id}  ${e.title}`);
        for (const a of e.aliases ?? []) console.log(`    alias        "${a}"`);
        for (const x of e.externalIds ?? []) console.log(`    external id  ${x}`);
        console.log('Run "npm run inbox -- relink --dry-run" to see what these link.');
        return 0;
      }
      case 'cancel': {
        if (!target || !values.reason) return usage();
        const { before, after } = await admin.cancel(target, values.reason);
        console.log(
          `Cancelled ${after._id} "${after.title}": phase ${before.phase} -> ${after.phase}.`,
        );
        return 0;
      }
      default:
        return usage();
    }
  },
  (err) => {
    if (
      err instanceof EventAdminError ||
      err instanceof MaterialError ||
      err instanceof LogoImageError
    ) {
      console.error(err.message);
      return 1;
    }
    return undefined;
  },
);
