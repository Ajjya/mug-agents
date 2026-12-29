import type { Event } from '../domain/event.schema.js';
import type { Speaker } from '../domain/speaker.schema.js';
import type { OrganisationsRepository } from '../repositories/organisations.repository.js';
import type { SpeakersRepository } from '../repositories/speakers.repository.js';
import type { ContactLite } from './people.js';
import type { RecordContext } from './record-view.js';

export interface ContextDeps {
  organisations: OrganisationsRepository;
  speakers: SpeakersRepository;
  /** Every contact (no addresses). */
  contacts: () => Promise<ContactLite[]>;
  organiser: { name?: string; email?: string };
  timeZone: string;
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
    if (r.speakerId) ids.add(r.speakerId.toLowerCase());
    if (r.presenter?.speakerId) ids.add(r.presenter.speakerId.toLowerCase());
  }
  const speakers = new Map<string, Speaker>();
  for (const id of ids) {
    const s = await deps.speakers.findById(id);
    if (s) speakers.set(id, s);
  }
  const contacts = new Map<string, ContactLite>();
  for (const c of await deps.contacts()) contacts.set(c._id.toLowerCase(), c);
  return {
    event,
    venue,
    coHosts,
    speakers,
    contacts,
    organiser: deps.organiser,
    timeZone: deps.timeZone,
  };
}
