import type { Db } from 'mongodb';
import type { AppConfig } from '../config/env.schema.js';
import type { Event } from '../domain/event.schema.js';
import type { Speaker } from '../domain/speaker.schema.js';
import type { OrganisationsRepository } from '../repositories/organisations.repository.js';
import type { SpeakersRepository } from '../repositories/speakers.repository.js';
import { eventMailReaderFor } from './event-mail.js';
import { segmentSpeakers } from './talk-order.js';
import { missingFiles, type MissingFile } from './needed-files.js';
import type { ContactLite } from './people.js';
import type { RecordContext } from './record-view.js';
import { deckNow } from '../deck/deck-slides.js';

interface ContextDeps {
  organisations: OrganisationsRepository;
  speakers: SpeakersRepository;
  /** Every contact (no addresses). */
  contacts: () => Promise<ContactLite[]>;
  organiser: { name?: string; email?: string };
  /** Config EVENT_CITY. */
  defaultCity?: string | undefined;
  timeZone: string;
  /** Required, so no caller of readiness can forget that a missing file blocks its output. */
  missingFiles: () => readonly MissingFile[];
  /** The deck as it is now. Asked only when an image on the record was drawn from it: the file is large, and on a drive. */
  deckNow?: (ctx: RecordContext) => RecordContext['deck'];
}

/** Everything the views need to name what the record refers to. Reads only. */
export async function loadRecordContext(event: Event, deps: ContextDeps): Promise<RecordContext> {
  const venue = event.venueOrganisationId
    ? await deps.organisations.findById(event.venueOrganisationId)
    : null;
  const coHosts = [];
  for (const id of event.coHostOrganisationIds) {
    const o = await deps.organisations.findById(id);
    if (o) coHosts.push(o);
  }
  const ids = new Set<string>();
  for (const t of event.speakers ?? []) ids.add(t.speakerId.toLowerCase());
  for (const r of event.runOfShow ?? []) {
    for (const id of segmentSpeakers(r)) ids.add(id.toLowerCase());
    if (r.presenter?.speakerId) ids.add(r.presenter.speakerId.toLowerCase());
  }
  const speakers = new Map<string, Speaker>();
  for (const id of ids) {
    const s = await deps.speakers.findById(id);
    if (s) speakers.set(id, s);
  }
  const contacts = new Map<string, ContactLite>();
  for (const c of await deps.contacts()) contacts.set(c._id.toLowerCase(), c);
  const ctx: RecordContext = {
    event,
    venue,
    coHosts,
    speakers,
    contacts,
    organiser: deps.organiser,
    ...(deps.defaultCity ? { defaultCity: deps.defaultCity } : {}),
    timeZone: deps.timeZone,
    missingFiles: deps.missingFiles(),
  };
  if (![...(event.handovers ?? []), ...(event.produced ?? [])].some((p) => p.imageFrom)) return ctx;
  const deck = deps.deckNow?.(ctx);
  return deck === undefined ? ctx : { ...ctx, deck };
}

/** `loadRecordContext` for a configured app: the organiser from config, the contacts from the database. */
export function recordContextLoader(
  db: Db,
  config: AppConfig,
  organisations: OrganisationsRepository,
  speakers: SpeakersRepository,
  /** The repository root: private/ lives under it. */
  root: string,
): (event: Event) => Promise<RecordContext> {
  const mail = eventMailReaderFor(db);
  const organiserEmail = config.ORGANISER_EMAIL ?? config.IMAP_USER;
  return (event) =>
    loadRecordContext(event, {
      organisations,
      speakers,
      contacts: () => mail.contacts(),
      organiser: {
        ...(config.ORGANISER_NAME ? { name: config.ORGANISER_NAME } : {}),
        ...(organiserEmail ? { email: organiserEmail } : {}),
      },
      defaultCity: config.EVENT_CITY,
      timeZone: config.EVENT_TIME_ZONE,
      missingFiles: () => missingFiles(root, config),
      deckNow: (ctx) => deckNow(ctx, config.DECK_OUTPUT_DIR, root),
    });
}
