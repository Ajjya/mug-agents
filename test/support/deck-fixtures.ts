import type { Event, EventSpeaker, RunOfShowItem } from '../../src/domain/event.schema.js';
import type { Organisation } from '../../src/domain/organisation.schema.js';
import type { Speaker, SpeakerStatus } from '../../src/domain/speaker.schema.js';
import type { RecordContext } from '../../src/events/record-view.js';

/** An event whose deck lacks nothing: one talk, solo. */
export const DECK_EVENT = 'dddddddddddddddddddddd01';
export const ANA = 'aaaaaaaaaaaaaaaaaaaaaaa1';
export const BEA = 'aaaaaaaaaaaaaaaaaaaaaaa2';
export const CY = 'aaaaaaaaaaaaaaaaaaaaaaa3';
const stamps = {
  version: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};
export const HOST: Organisation = {
  _id: 'bbbbbbbbbbbbbbbbbbbbbb01',
  name: 'Sprocket User Group',
  kind: 'user_group',
  contacts: [],
  history: [],
  ...stamps,
};

export const VENUE_LOGO = { path: 'private/venue.png', addedAt: '2026-12-01T00:00:00.000Z' };

export const speakerOn = (
  id: string,
  name: string,
  status: SpeakerStatus = 'confirmed',
): Speaker => ({
  _id: id,
  name,
  emails: [],
  handles: {},
  topics: [],
  links: {},
  perEvent: [{ eventId: DECK_EVENT, status, updatedAt: '2026-12-01T00:00:00.000Z' }],
  ...stamps,
});
export const talkOf = (speakerId: string, over: Partial<EventSpeaker> = {}): EventSpeaker => ({
  speakerId,
  title: 'Change streams at scale',
  affiliation: 'Data Gardener at Sprocket & Co.',
  photo: { path: 'private/p.jpg', addedAt: '2026-12-01T00:00:00.000Z', source: 'by mail' },
  ...over,
});
export const segment = (speakerId: string): RunOfShowItem => ({
  kind: 'speaker',
  speakerId,
  runBy: { organiser: true },
});

export function deckContext(
  over: { [K in keyof Event]?: Event[K] | undefined },
  speakers = [speakerOn(ANA, 'Ana Ferreira'), speakerOn(BEA, 'Bea Two'), speakerOn(CY, 'Cy Three')],
): RecordContext {
  const event = {
    _id: DECK_EVENT,
    title: 'Sample meetup',
    phase: 'planning',
    date: '2027-03-02T18:30:00.000Z',
    startTime: '18:30',
    endTime: '20:30',
    coHostOrganisationIds: [],
    agenda: [],
    listing: { registrationUrl: 'https://luma.com/sample' },
    speakers: [talkOf(ANA)],
    runOfShow: [segment(ANA)],
    ...stamps,
    ...over,
  } as Event;
  return {
    event,
    venue: {
      ...HOST,
      _id: 'bbbbbbbbbbbbbbbbbbbbbb02',
      name: 'Cogwheel Works',
      kind: 'venue',
      address: 'Rua 1',
      logos: { venue: VENUE_LOGO },
    },
    coHosts: [],
    speakers: new Map(speakers.map((s) => [s._id, s])),
    contacts: new Map(),
    organiser: { name: 'Org Aniser' },
    timeZone: 'Europe/Lisbon',
  };
}
