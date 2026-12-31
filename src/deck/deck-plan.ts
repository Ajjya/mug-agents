import type { EventSpeaker } from '../domain/event.schema.js';
import { logoCaption, logoFor, purposeName } from '../domain/organisation-logo.js';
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
 * The position also picks the set, A or B in turn (SETS in tools/deck/deck.py), so a speaker with no segment has no talk number and no slide: never guessed.
 */

export interface PlannedSpeaker {
  name: string;
  /** Absent: not known yet, the kit's text stays. Empty: nothing to say there. */
  role?: string;
  company?: string;
  /** Repository-relative. */
  photo?: string;
}

/** The talk slides take the day and time from here too. The kit has no registration link (specs/M12-deck.md, 2a). */
export interface PlannedOpening {
  joint: boolean;
  title: string;
  day?: string;
  time?: string;
  venue?: string;
  address?: string;
  /** The co-host's. Repository-relative. */
  logo?: string;
  /** The venue's, on the HOSTED AT card: no opening is made without it. Repository-relative. */
  venueLogo?: string;
  /** Nobody hosts it: the HOSTED AT block is taken off. */
  online?: true;
}

export interface PlannedTalk {
  number: number;
  title: string;
  speakers: PlannedSpeaker[];
  /** The co-host's, for the tone of this slide's title half, beside the MongoDB logo. Repository-relative. */
  logo?: string;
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

/** The kit has a talk slide for one, two, three and four speakers: tools/deck/deck.py takes the one for their number. */
const KIT_SPEAKERS = 4;

/** The tone of the half the title and the logos are on: SETS in tools/deck/deck.py, talks alternate from the dark one. */
export const talkLogoPurpose = (number: number): 'talkDark' | 'talkLight' =>
  number % 2 === 1 ? 'talkDark' : 'talkLight';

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

/** 18:30 -> "06:30 PM", as the kit writes a time. */
export function kitTime(time: string): string {
  const [h, m] = time.split(':') as [string, string];
  const hour = Number(h);
  return `${String(hour % 12 === 0 ? 12 : hour % 12).padStart(2, '0')}:${m} ${hour < 12 ? 'AM' : 'PM'}`;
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

  // ---- on the opening and on every talk slide ----
  const everywhere: Precondition[] = [];
  if (!e.startTime || !e.endTime) {
    const lacking = [...(e.startTime ? [] : ['start']), ...(e.endTime ? [] : ['end'])];
    everywhere.push({
      short: `the ${lacking.join(' and ')} time`,
      what: `the ${lacking.join(' and ')} time: the kit's own time shows until then`,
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
  const hosted: Precondition[] = [];
  const virtual = e.venue?.mode === 'virtual';
  const venue = virtual || e.venue?.mode === 'tbc' ? null : ctx.venue;
  const venueLogo = venue && logoFor(venue, 'venue')?.path;
  if (!virtual && !venue)
    hosted.push({
      short: 'a venue',
      what: 'a venue, whose name and logo are on the slide; the slide is not produced without them',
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
  if (venue && !venueLogo)
    hosted.push({
      short: "the venue's logo",
      what: `the logo of ${venue.name} for ${purposeName('venue')}: the slide is not produced without it`,
      owner: 'you',
      how: `send it to the bot as a file, with the caption "${logoCaption(venue.name, 'venue')}"`,
    });
  const host = ctx.coHosts.length === 1 ? ctx.coHosts[0] : undefined;
  const logo = host && logoFor(host, 'mainSlide')?.path;
  const purpose = purposeName('mainSlide');
  const tooMany: Precondition[] =
    ctx.coHosts.length > 1
      ? [
          {
            short: 'one co-host logo',
            what: `one co-host logo: the kit has a place for one, and the event has ${String(ctx.coHosts.length)} co-hosts (${ctx.coHosts.map((o) => o.name).join(', ')})`,
            owner: 'you',
          },
        ]
      : [];
  own.push(...tooMany);
  if (host && !logo)
    own.push({
      short: `the co-host's logo for ${purpose}`,
      what: `the logo of ${host.name} for ${purpose}: the kit's stand-in, a second MongoDB logo, shows until then`,
      owner: 'you',
      how: `send it to the bot as a file, with the caption "${logoCaption(host.name, 'mainSlide')}"`,
    });

  const opening: PlannedOpening = {
    joint,
    title: e.displayTitle ?? e.title,
    ...(day ? { day: kitDay(day) } : {}),
    ...(e.startTime && e.endTime
      ? { time: `${kitTime(e.startTime)} - ${kitTime(e.endTime)}` }
      : {}),
    ...(virtual ? { venue: 'Online', address: '', online: true } : {}),
    ...(venue ? { venue: venue.name, ...(venue.address ? { address: venue.address } : {}) } : {}),
    ...(logo ? { logo } : {}),
    ...(venueLogo ? { venueLogo } : {}),
  };
  const slides: PlannedSlide[] = [
    {
      key: 'opening',
      label: 'Opening slide',
      needs: [...date, ...hosted],
      standIns: [...own, ...everywhere],
    },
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
    // The co-host's logo beside MongoDB's. Never the other tone's: it would not be readable.
    const tone = number === undefined ? undefined : talkLogoPurpose(number);
    const partner = host && tone && logoFor(host, tone)?.path;
    if (tone) standIns.push(...tooMany);
    if (host && tone && !partner)
      standIns.push({
        short: `the co-host's logo for ${purposeName(tone)}`,
        what: `the logo of ${host.name} for ${purposeName(tone)}: only MongoDB's is on the slide until then`,
        owner: 'you',
        how: `send it to the bot as a file, with the caption "${logoCaption(host.name, tone)}"`,
      });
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
      standIns: [...standIns, ...everywhere],
      ...(first ? { speakerId: first.speakerId } : {}),
      speakerIds: members.map((t) => t.speakerId),
      photos,
      ...(needs.length === 0 && number !== undefined && title
        ? {
            talk: {
              number,
              title,
              ...(partner ? { logo: partner } : {}),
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

/** One thing a slide prints, or a picture on it. */
export interface PrintedFact {
  label: string;
  /** As it is printed. For a picture, its file: a new one has a new name. */
  value: string;
  picture?: true | undefined;
}

/**
 * What the record puts on one slide. Kept with the slide when it is built, and compared with the record as it is later: a
 * picture that shows yesterday's time must not go out. The intro and the closing print nothing of the record.
 */
export function printedFacts(plan: DeckPlan, key: string): PrintedFact[] {
  const out: PrintedFact[] = [];
  const add = (label: string, value: string | undefined, picture = false): void => {
    if (value) out.push({ label, value, ...(picture ? { picture: true as const } : {}) });
  };
  const o = plan.opening;
  const talk = plan.slides.find((s) => s.key === key)?.talk;
  if (key !== 'opening' && !talk) return out;
  add('date', o.day);
  add('time', o.time);
  if (key === 'opening') {
    add('event title', o.title);
    add('venue', o.venue);
    add('venue address', o.address);
    add("co-host's logo", o.logo, true);
    add("venue's logo", o.venueLogo, true);
  }
  if (talk) {
    add('talk title', talk.title);
    talk.speakers.forEach((s, i) => {
      const who = talk.speakers.length > 1 ? `speaker ${String(i + 1)}` : 'speaker';
      add(who, s.name);
      add(`${who}'s role`, s.role);
      add(`${who}'s company`, s.company);
      add(`${who}'s photo`, s.photo, true);
    });
    add("co-host's logo", talk.logo, true);
  }
  return out;
}

/** A fact that is not on the record as it was printed. */
export interface Moved {
  label: string;
  was: string | null;
  now: string | null;
  picture: boolean;
}
export function movedFacts(was: readonly PrintedFact[], now: readonly PrintedFact[]): Moved[] {
  const labels = new Set([...was, ...now].map((f) => f.label));
  return [...labels].flatMap((label) => {
    const [a, b] = [was, now].map((l) => l.find((f) => f.label === label));
    return a?.value === b?.value
      ? []
      : [
          {
            label,
            was: a?.value ?? null,
            now: b?.value ?? null,
            picture: a?.picture ?? b?.picture ?? false,
          },
        ];
  });
}

/** What a picture that waits shows and the record no longer says, one line each. Empty: it may go out. */
export function imageChanges(
  ctx: RecordContext,
  shows: { key: string; facts: PrintedFact[] } | undefined,
): string[] {
  if (!shows) return [];
  return movedFacts(shows.facts, printedFacts(deckPlan(ctx), shows.key)).map((m) =>
    m.picture
      ? `on the image, ${m.label}: another file`
      : `on the image, ${m.label}: ${m.was ?? 'nothing'} -> ${m.now ?? 'nothing'}`,
  );
}
