import type { EventSpeaker } from '../domain/event.schema.js';
import { logoFor, OPENING_PANEL, otherBackground } from '../domain/organisation-logo.js';
import { utcToLocal, weekdayName } from '../events/local-time.js';
import { numberedTalks } from '../events/talk-order.js';
import type { Precondition } from '../events/readiness.js';
import {
  activeTalks,
  isConfirmed,
  isDeclined,
  speakerName,
  statusFor,
  type RecordContext,
} from '../events/record-view.js';

/**
 * M12: the event deck as the record allows it, slide by slide. Pure: no kit, no font, no file.
 *
 * A slide lacks two kinds of thing. `needs` are what it cannot be made without: no slide. `standIns` are what it can be
 * made without, the kit's own text staying in the place: the slide is in the deck, and is reported as blocked, because
 * it must not be published like that. Whether a text FITS is measured with the kit's fonts, in tools/deck/deck.py.
 *
 * Talk order is the run of show's (events/talk-order.ts): the n-th `speaker` segment is talk n, with all who give it.
 * The position also picks the colour, so a speaker with no segment has no talk number and no slide: never guessed.
 */

export interface PlannedSpeaker {
  name: string;
  /** Absent: not known yet, the kit's text stays. Empty: nothing to say there. */
  role?: string;
  company?: string;
  /** Repository-relative. */
  photo?: string;
}

export interface PlannedOpening {
  joint: boolean;
  title: string;
  day?: string;
  time?: string;
  /** For the talk slides, which take the day and time from here too. The opening shows no link. */
  link?: string;
  venue?: string;
  address?: string;
  /** Repository-relative. */
  logo?: string;
}

export interface PlannedTalk {
  number: number;
  title: string;
  speakers: PlannedSpeaker[];
}

export interface PlannedSlide {
  /** As tools/deck/deck.py names it: `opening`, `talk-1`. A talk with no place yet is `unplaced-<speakerId>`. */
  key: string;
  label: string;
  needs: Precondition[];
  standIns: Precondition[];
  /** The first of its speakers: where a display title is put. */
  speakerId?: string;
  speakerIds?: string[];
  /** The ones of `standIns` that ask for a photo, and whose. */
  photos?: { speakerId: string; ask: Precondition }[];
  talk?: PlannedTalk;
}

export interface DeckPlan {
  opening: PlannedOpening;
  slides: PlannedSlide[];
}

/** The places for a speaker on a talk slide of the kit. */
const KIT_SPEAKERS = 4;

const lc = (s: string): string => s.toLowerCase();

/** "TUESDAY, FEBRUARY 23, 2027", as the kit writes a day. */
export function kitDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const month = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', {
    month: 'long',
    timeZone: 'UTC',
  });
  return `${weekdayName(day)}, ${month} ${String(d)}, ${String(y)}`.toUpperCase();
}

/** 18:30 -> "0630 PM", as the kit writes a time. */
export function kitTime(time: string): string {
  const [h, m] = time.split(':') as [string, string];
  const hour = Number(h);
  return `${String(hour % 12 === 0 ? 12 : hour % 12).padStart(2, '0')}${m} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** "Data Gardener at Sprocket & Co." -> the kit's two lines. With no "at" it is all one line, the other left empty. */
export function roleAndCompany(affiliation: string): { role: string; company: string } {
  const m = /^(.+?)\s+(?:at|@)\s+(.+)$/i.exec(affiliation.trim());
  return m ? { role: m[1] ?? '', company: m[2] ?? '' } : { role: affiliation.trim(), company: '' };
}

export function deckPlan(ctx: RecordContext): DeckPlan {
  const e = ctx.event;
  const id = e._id;
  const set = (field: string, what: string): string =>
    `npm run event -- set ${id} --field ${field} --value "${what}"`;
  const day = e.date ? utcToLocal(e.date, ctx.timeZone).day : undefined;
  const link = e.listing?.registrationUrl;

  // ---- on every talk slide, and not on the opening, which has no link ----
  const onTalks: Precondition[] = [];
  if (!link)
    onTalks.push({
      short: 'the registration link',
      what: "the registration link: the kit's own link shows until the Luma page has one",
      owner: 'you',
      how: set('listing.registrationUrl', 'https://...'),
    });
  // ---- on the opening and on every talk slide ----
  const everywhere: Precondition[] = [];
  if (!e.startTime || !e.endTime) {
    const lacking = [...(e.startTime ? [] : ['start']), ...(e.endTime ? [] : ['end'])];
    everywhere.push({
      short: `the ${lacking.join(' and ')} time`,
      what: `the ${lacking.join(' and ')} time: the kit's "0600 PM - 0800 PM" shows until then`,
      owner: 'you',
      how: set(e.startTime ? 'endTime' : 'startTime', 'HH:MM'),
    });
  }

  // ---- the opening ----
  const date: Precondition[] = day
    ? []
    : [
        {
          short: 'an event date',
          what: 'an event date',
          owner: 'you',
          how: 'set it on the record',
        },
      ];
  const joint = ctx.coHosts.length > 0;
  const own: Precondition[] = [];
  const virtual = e.venue?.mode === 'virtual';
  const venue = virtual || e.venue?.mode === 'tbc' ? null : ctx.venue;
  if (!virtual && !venue)
    own.push({
      short: 'a venue',
      what: 'a venue: the kit\'s "VENUE" shows until then',
      owner: 'you',
      how: `npm run event -- venue ${id} --organisation <orgId> (or --name "..." to create one)`,
    });
  else if (venue && !venue.address)
    own.push({
      short: 'the venue address',
      what: `the venue address, on the organisation ${venue.name}: the kit's "Address" shows until then`,
      owner: 'you',
      how: `npm run event -- venue ${id} --address "..."`,
    });
  const host = ctx.coHosts.length === 1 ? ctx.coHosts[0] : undefined;
  const logo = host && logoFor(host, OPENING_PANEL)?.path;
  if (ctx.coHosts.length > 1)
    own.push({
      short: 'one co-host logo',
      what: `one co-host logo: the kit has a place for one, and the event has ${String(ctx.coHosts.length)} co-hosts (${ctx.coHosts.map((o) => o.name).join(', ')})`,
      owner: 'you',
    });
  else if (host && !logo) {
    // Only the other version stored: said, and never used here or made into this one.
    const only = logoFor(host, otherBackground(OPENING_PANEL));
    own.push({
      short: only ? `the co-host's logo for ${OPENING_PANEL} backgrounds` : "the co-host's logo",
      what: `the logo of ${host.name} for ${OPENING_PANEL} backgrounds${only ? ` (only the one for ${otherBackground(OPENING_PANEL)} backgrounds is stored)` : ''}: the kit's stand-in, a second MongoDB logo, shows until then`,
      owner: 'you',
      how: `send it to the bot as a file, with the caption "${host.name} logo for ${OPENING_PANEL} background"`,
    });
  }

  const opening: PlannedOpening = {
    joint,
    title: e.displayTitle ?? e.title,
    ...(day ? { day: kitDay(day) } : {}),
    ...(e.startTime && e.endTime
      ? { time: `${kitTime(e.startTime)} - ${kitTime(e.endTime)}` }
      : {}),
    ...(link ? { link } : {}),
    ...(virtual ? { venue: 'Online', address: '' } : {}),
    ...(venue ? { venue: venue.name, ...(venue.address ? { address: venue.address } : {}) } : {}),
    ...(logo ? { logo } : {}),
  };
  const slides: PlannedSlide[] = [
    { key: 'opening', label: 'Opening slide', needs: date, standIns: [...own, ...everywhere] },
  ];

  // ---- the talks ----
  const talks = activeTalks(ctx);
  const ros = numberedTalks(e.runOfShow ?? [], (x) => isDeclined(ctx, x));
  const talkOf = (speakerId: string): EventSpeaker =>
    talks.find((t) => lc(t.speakerId) === lc(speakerId)) ?? { speakerId };

  /** One slide: talk `number` and everyone who gives it. With no number, one speaker who has no place yet. */
  const talkSlide = (members: EventSpeaker[], number: number | undefined): PlannedSlide => {
    const needs = [...date];
    const standIns: Precondition[] = [];
    const photos: NonNullable<PlannedSlide['photos']> = [];
    const [first] = members;
    const names = members.map((t) => speakerName(ctx, t.speakerId)).join(' and ');
    if (!first)
      needs.push({
        short: 'a speaker',
        shortPlural: 'speakers',
        what: `talk ${String(number)}: a speaker`,
        owner: 'you',
        how: `send the bot a note: "talk ${String(number)}, speakers ..."`,
      });
    if (members.length > KIT_SPEAKERS)
      needs.push({
        short: `at most ${String(KIT_SPEAKERS)} speakers`,
        what: `at most ${String(KIT_SPEAKERS)} speakers: the kit has no room for ${String(members.length)}`,
        owner: 'you',
      });
    for (const t of members) {
      const who = speakerName(ctx, t.speakerId);
      if (!isConfirmed(ctx, t))
        needs.push({
          short: 'confirmation',
          shortPlural: 'confirmations',
          what: `${who} confirmed for this event (status: ${statusFor(ctx.speakers.get(lc(t.speakerId)), id) ?? 'none'})`,
          owner: 'you',
        });
      if (number === undefined)
        needs.push({
          short: 'a place in the run of show',
          what: `${who}: a place in the run of show, which orders the talks`,
          owner: 'you',
          how: `send the bot a note: "talk <n>, speaker ${who}"`,
        });
      if (!t.affiliation)
        standIns.push({
          short: 'a role and company',
          what: `${who}: role and company (affiliation)`,
          owner: 'you',
          how: set(`speakers.${t.speakerId}.affiliation`, 'Role at Company'),
        });
      // Asked for once they are confirmed. It comes from the organiser, never from a profile page.
      if (!t.photo && isConfirmed(ctx, t)) {
        const ask: Precondition = {
          short: 'a photo',
          shortPlural: 'photos',
          what: `${who}: photo`,
          owner: 'you',
          how: `send it to the bot with a caption that names them: "photo of ${who}"`,
        };
        standIns.push(ask);
        photos.push({ speakerId: t.speakerId, ask });
      }
    }
    // One talk has one title, on whichever of its speakers it was put. Two different ones: neither is chosen.
    const short = members.find((t) => t.displayTitle)?.displayTitle;
    const titles = [
      ...new Map(
        members.flatMap((t) => (t.title ? [[lc(t.title.trim()), t.title] as const] : [])),
      ).values(),
    ];
    if (first && titles.length === 0 && !short)
      needs.push({
        short: 'a title',
        shortPlural: 'titles',
        what: `${names}: title`,
        owner: 'you',
        how: set(`speakers.${first.speakerId}.title`, '...'),
      });
    else if (first && titles.length > 1 && !short)
      needs.push({
        short: 'one title',
        what: `${names}: one title for their talk, not ${titles.map((t) => `"${t}"`).join(' and ')}`,
        owner: 'you',
        how: set(`speakers.${first.speakerId}.displayTitle`, '...'),
      });
    const title = short ?? titles[0];
    return {
      key:
        number === undefined ? `unplaced-${lc(first?.speakerId ?? '')}` : `talk-${String(number)}`,
      label: `${number === undefined ? 'Talk' : `Talk ${String(number)}`}${names ? `, ${names}` : ''}`,
      needs,
      standIns: [...standIns, ...onTalks, ...everywhere],
      ...(first ? { speakerId: first.speakerId } : {}),
      speakerIds: members.map((t) => t.speakerId),
      photos,
      ...(needs.length === 0 && number !== undefined && title
        ? {
            talk: {
              number,
              title,
              speakers: members.map((t) => ({
                name: speakerName(ctx, t.speakerId),
                ...(t.affiliation ? roleAndCompany(t.affiliation) : {}),
                ...(t.photo ? { photo: t.photo.path } : {}),
              })),
            },
          }
        : {}),
    };
  };
  const placed = new Set<string>();
  for (const t of ros) {
    // Named in two segments: the first is their talk. A later one with nobody else in it is not a slide of its own.
    const members = t.speakerIds.filter((x) => !placed.has(lc(x)));
    if (members.length === 0 && t.speakerIds.length > 0) continue;
    for (const x of members) placed.add(lc(x));
    slides.push(talkSlide(members.map(talkOf), t.number));
  }
  for (const t of talks) if (!placed.has(lc(t.speakerId))) slides.push(talkSlide([t], undefined));
  if (talks.length === 0 && ros.length === 0)
    slides.push({
      key: 'talks',
      label: 'Talk slides',
      needs: [
        {
          short: 'a confirmed speaker',
          what: 'at least one confirmed speaker: no speaker is on the record',
          owner: 'you',
        },
      ],
      standIns: [],
    });
  return { opening, slides };
}
