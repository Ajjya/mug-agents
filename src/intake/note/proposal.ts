import { SPEAKER_TRANSITIONS } from '../../agents/speakers/transitions.js';
import type { Event } from '../../domain/event.schema.js';
import type { Organisation, OrganisationKind } from '../../domain/organisation.schema.js';
import type { Speaker } from '../../domain/speaker.schema.js';
import type { ProposedField, Question } from '../../domain/telegram.schema.js';
import { organisationNamed } from '../../domain/event-identity.js';
import { foldName } from '../../events/import-document.js';
import { mentions } from './event-match.js';
import { nearOrganisations, negationCue, retractionCue } from './guards.js';
import { coHostsReplaced, namesTheSame, retract, sameName } from './retract.js';
import { utcToLocal } from '../../events/local-time.js';
import { dayMonth } from '../../events/readiness.js';
import { findContactDetails, verbatimIn, type NoteIntake } from '../../events/speaker-intake.js';
import {
  normaliseDetail,
  isUnlikelyCapacity,
  parseCount,
  parseFood,
  parseMinutes,
  parseNoteDay,
  PARSER_READS,
} from './note-values.js';
import { numberedTalks } from '../../events/talk-order.js';
import { isConfirmedStatus } from '../../events/record-view.js';
import {
  speakerCalled,
  stillUnconfirmed,
  talkAssignments,
  talksNumbered,
} from './talk-speakers.js';
import { isRole, readAffiliation, readTitle, without } from './talk-facts.js';
import { unreadRuns } from './unread.js';
import { readingText, readTime, type TimeReading } from './clock.js';

/**
 * M6: a note and the model's spans -> the fields proposed for ONE event (or a new one), each shown beside the part of
 * the note it came from. Pure.
 *
 * THE VERBATIM RULE IS ON THE SPAN. Every proposed field carries the span of the note it came from, and that span must
 * be found in the note exactly as written (whitespace aside) or the field is dropped. The STORED value is derived from
 * the span in code ("23 Feb" -> 2027-02-23, "50 people" -> 50) and shown beside it; it is not itself required to be a
 * substring of the note, and that is not a loosening of the rule: the rule never applied to the value.
 *
 * Contact details (emails, phone numbers) are found in code in the note as written, before any model sees it, and are
 * proposed as facts with the note as their source. Abstracts, bios and listing text are never proposed; a talk's title
 * is (31 Dec 2026, talk-facts.ts), and its words are read as nothing else.
 */

export interface ProposalContext {
  /** The event the note is for; undefined for a new event. */
  event?: Event;
  /** The event's venue organisation, if it has one. */
  venue: Organisation | null;
  organisations: Organisation[];
  speakers: Speaker[];
  timeZone: string;
  /** The local day the note was written, YYYY-MM-DD (a date without a year is read against it). */
  writtenOn: string;
  /** M8: approval requests waiting with a draft to a speaker of this event, by speaker id (lower case). */
  waitingDrafts?: ReadonlyMap<string, readonly string[]>;
  /** M12: the picture sent with the note, a file under private/. */
  photo?: string;
}

interface Proposal {
  fields: ProposedField[];
  /** What was not taken, and why; what was already on the record. */
  notes: string[];
  /** M8: questions only the retraction can ask (which of two speakers called Basil). */
  questions?: Question[];
}

export const PROSE_REFUSAL =
  "Abstracts, bios and listing text are not taken from a note: they come from the speaker's own words (npm run event -- intake).";
const PROSE_WORDS = /\b(abstract|bio|about me|about the author|description)\b/i;

const notRead = (words: string): string =>
  `Not read: "${words}". If it matters, send it in a note of its own.`;

const same = (a: string, b: string): boolean => foldName(a) === foldName(b);

/** Whether the note itself says a list value joins the others or replaces them ("also", "instead"). */
export function listModeFromNote(note: string): 'join' | 'replace' | undefined {
  const join = /\b(also|as well|another|additional|joins?|joining)\b/i.test(note);
  const replace = /\b(instead|replaces?|replacing|no longer|swap(?:ped)?|rather than)\b/i.test(
    note,
  );
  return join === replace ? undefined : join ? 'join' : 'replace';
}

const KIND_WORDS: [RegExp, OrganisationKind][] = [
  [/\b(user group|meetup group|community|meetup)\b/i, 'user_group'],
  [/\b(company|startup|firm)\b/i, 'company'],
  [/\b(sponsor|sponsoring)\b/i, 'sponsor'],
  [/\b(venue|space|office|offices|hub|auditorium)\b/i, 'venue'],
];
/** The kind of a new organisation when the note says it, in the name or right beside it ("Lisbon Python User Group"). */
export function kindFromNote(note: string, name: string): OrganisationKind | undefined {
  const i = note.toLowerCase().indexOf(name.toLowerCase());
  if (i < 0) return undefined;
  // The name itself counts: "Lisbon Python User Group" says what it is.
  const near = note.slice(Math.max(0, i - 25), i + name.length + 25);
  const kinds = new Set(KIND_WORDS.filter(([re]) => re.test(near)).map(([, k]) => k));
  return kinds.size === 1 ? [...kinds][0] : undefined;
}

export const KIND_LABEL: Record<OrganisationKind, string> = {
  venue: 'a venue',
  company: 'a company',
  user_group: 'a user group',
  sponsor: 'a sponsor',
};

/** A value that reads more than one way: the readings, for the organiser to pick from. */
const oneOf = (
  values: readonly number[],
  display: (v: number, i: number) => string,
): Pick<ProposedField, 'alternatives'> =>
  values.length > 1
    ? { alternatives: values.map((v, i) => ({ value: String(v), display: display(v, i) })) }
    : {};

export function buildProposal(note: string, given: NoteIntake, c: ProposalContext): Proposal {
  // M8: a name the model ALSO put in a field, in words that say it is no longer so, is a retraction only: never
  // added, never asked, never "already on the record".
  // A note read before there was a title or an affiliation has neither.
  const older: Partial<NoteIntake> = { talk_title: null, speaker_affiliation: null };
  const x: NoteIntake = { ...older, ...given };
  for (const r of given.no_longer ?? []) {
    if (!retractionCue(r.words) || !verbatimIn(r.name, note)) continue;
    const plain = {
      co_host: 'co_host',
      venue_name: 'venue_name',
      speaker_name: 'speaker_name',
    } as const;
    const k = plain[r.field];
    const v = x[k];
    if (v !== null && sameName(v, r.name)) x[k] = null;
  }
  const fields: ProposedField[] = [];
  const notes: string[] = [];
  const e = c.event;
  const span = (v: string | null): string | undefined => {
    if (v === null) return undefined;
    if (!verbatimIn(v, note)) {
      notes.push(`"${v}" is not in your note as written: not taken.`);
      return undefined;
    }
    return v.trim();
  };
  // ---- the talk's title, and the speaker's role and company: their words are read as nothing else ----
  const manyTalks = talksNumbered(note).size > 1;
  const titleSpan = span(x.talk_title);
  if (titleSpan && manyTalks)
    notes.push(
      `Title "${titleSpan}" not taken: this note is about more than one talk. Send one note for each.`,
    );
  const title =
    titleSpan && !manyTalks ? readTitle(note, titleSpan, x.speaker_name ?? undefined) : undefined;
  /** The note without its title: "Why Not SQL" or "Joins in MongoDB" says nothing about anything else in it. */
  const plain = titleSpan && (manyTalks || title?.clear) ? without(note, titleSpan) : note;
  const affiliationSpan = span(x.speaker_affiliation);
  const affiliation = affiliationSpan ? readAffiliation(plain, affiliationSpan) : undefined;
  /** What was read in code, and not from the model's spans. */
  const readHere: string[] = [];
  /** What stands before "by <name>" is the talk, one word or five: said however short it is. */
  const beforeBy: string[] = [];
  /** The model's spans that code did not take and gave no reason for: still unread. */
  const refused = new Set<string>();
  if (titleSpan && !manyTalks && !title) refused.add(titleSpan);
  if (affiliationSpan && !affiliation) refused.add(affiliationSpan);
  const add = (f: Omit<ProposedField, 'confirmed'>): void => {
    fields.push({ ...f, confirmed: false });
  };
  /**
   * A value whose words appear in the note only inside a name the note also gives ("Lisbon" in "Lisbon JUG") is part of
   * that name, not a value of its own: not taken, and said so.
   */
  const insideAName = (v: string | undefined, names: (string | null)[]): string | undefined => {
    if (v === undefined) return undefined;
    const containing = names.filter(
      (n): n is string => n !== null && n !== v && foldName(n).includes(foldName(v)),
    );
    if (containing.length === 0) return v;
    const count = (hay: string): number => foldName(hay).split(foldName(v)).length - 1;
    const inNames = containing.reduce((k, n) => k + count(n), 0);
    if (count(note) > inNames) return v;
    notes.push(`"${v}" is part of the name "${containing[0] ?? ''}" here: not taken on its own.`);
    return undefined;
  };
  /**
   * M8: something already on the record, named beside words that say it is no longer so ("not", "dropped out"; not
   * "only" or "instead", which leave it where it is): asked, not reported as "already on the record".
   */
  const saysNoLonger = (v: string): boolean => {
    const cue = negationCue(plain, v);
    return cue !== undefined && retractionCue(cue) !== undefined;
  };
  const already = (what: string): void => {
    notes.push(`Already on the record: ${what}.`);
  };
  /** A name not stored: to be created, with its kind from the note when the note says it, else asked. */
  const newOrg = (
    name: string,
    linked: (id: string) => boolean,
  ): Pick<ProposedField, 'unknownOrg' | 'orgKind' | 'nearOrgs'> => {
    const kind = kindFromNote(note, name);
    const near = nearOrganisations(c.organisations, name).map((o) => ({
      id: o._id,
      name: o.name,
      ...(linked(o._id) ? { already: true } : {}),
    }));
    return {
      unknownOrg: true,
      ...(kind ? { orgKind: kind } : {}),
      ...(near.length > 0 ? { nearOrgs: near } : {}),
    };
  };
  /** A list that already holds others: joins or replaces, from the note's words when it says so, else asked. */
  const listMode = listModeFromNote(plain);
  const listOf = (others: string[]): Pick<ProposedField, 'listOthers' | 'listMode'> =>
    others.length === 0 ? {} : { listOthers: others, ...(listMode ? { listMode } : {}) };
  /**
   * A record this note links (a venue, a co-host) was free text in the event's notes until now: each notes line naming
   * it is offered for removal, on its own button, so the record does not say it twice. Other lines stay.
   */
  const offerNotesLines = (fromSpan: string, names: string[], what: string): void => {
    for (const line of e?.notes?.split('\n') ?? [])
      if (
        line.trim() !== '' &&
        names.some((n) => mentions(line, n)) &&
        !fields.some((f) => f.key === 'notesLineRemoved' && f.value === line)
      )
        add({
          key: 'notesLineRemoved',
          span: fromSpan,
          value: line,
          display: `remove from the event's notes: "${line.trim()}" (${what} is now a linked organisation)`,
        });
  };

  // ---- when ----
  const dateSpan = span(x.event_date);
  const currentDay = e?.date ? utcToLocal(e.date, c.timeZone).day : undefined;
  if (dateSpan) {
    const d = parseNoteDay(dateSpan, c.writtenOn, currentDay);
    if (d.ok) {
      if (currentDay === d.value) already(`the date, ${dayMonth(d.value)}`);
      else
        add({
          key: 'date',
          span: dateSpan,
          value: d.value,
          display: `date: ${dayMonth(d.value)} ${d.value.slice(0, 4)}`,
          ...(currentDay ? { replaces: `${dayMonth(currentDay)} ${currentDay.slice(0, 4)}` } : {}),
        });
    } else if (d.alternatives && d.alternatives.length > 0) {
      const readings = d.alternatives.filter((v) => v !== currentDay);
      if (readings.length < d.alternatives.length)
        already(`the date, ${dayMonth(currentDay ?? '')} (one reading of "${dateSpan}")`);
      else
        add({
          key: 'date',
          span: dateSpan,
          value: readings[0] ?? '',
          display: `date: ${dayMonth(readings[0] ?? '')} ${(readings[0] ?? '').slice(0, 4)}`,
          alternatives: readings.map((v) => ({
            value: v,
            display: `${dayMonth(v)} ${v.slice(0, 4)}`,
          })),
          ...(currentDay ? { replaces: `${dayMonth(currentDay)} ${currentDay.slice(0, 4)}` } : {}),
        });
    } else if (d.month !== undefined) {
      // A month alone says which event, not which day: it is never a field.
      if (currentDay && Number(currentDay.slice(5, 7)) === d.month)
        already(`the date, ${dayMonth(currentDay)} (you wrote "${dateSpan}")`);
      else if (currentDay)
        notes.push(
          `You wrote "${dateSpan}"; the event is on ${dayMonth(currentDay)}. The date is not changed by a month alone.`,
        );
      else notes.push(`"${dateSpan}" is a month, not a day: no date taken.`);
    } else notes.push(`Date not taken: ${d.why}.`);
  }
  const startSpan = span(x.start_time);
  const endSpan = span(x.end_time);
  const starts = startSpan ? readTime(startSpan, note, 'start') : undefined;
  const ends = endSpan ? readTime(endSpan, note, 'end') : undefined;
  const time = (key: 'startTime' | 'endTime', value: string, words: string): void => {
    const label = key === 'startTime' ? 'start time' : 'end time';
    const current = e?.[key];
    if (current === value) already(`${label} ${value}`);
    else
      add({
        key,
        span: words,
        value,
        display: `${label}: ${value}`,
        ...(current ? { replaces: current } : {}),
      });
  };
  /** Read more than one way: asked. A reading that is a range brings its end time with it. */
  const askTime = (
    key: 'startTime' | 'endTime',
    r: { words: string; readings: TimeReading[] },
  ): void => {
    const label = key === 'startTime' ? 'start time' : 'end time';
    const current = e?.[key];
    const known = r.readings.find(
      (t) => t.start === current && (t.end === undefined || t.end === e?.endTime),
    );
    if (known) {
      already(`${label} ${readingText(known)} (one reading of "${r.words}")`);
      return;
    }
    add({
      key,
      span: r.words,
      value: r.readings[0]?.start ?? '',
      display: `${label}: ${r.readings[0] ? readingText(r.readings[0]) : ''}`,
      alternatives: r.readings.map((t) => ({
        value: t.start,
        display: readingText(t),
        ...(t.end && t.end !== e?.endTime
          ? { end: { value: t.end, ...(e?.endTime ? { replaces: e.endTime } : {}) } }
          : {}),
      })),
      ...(current ? { replaces: current } : {}),
    });
  };
  /** The end the start's own words gave ("18-20"), or left to the answer. */
  let endFrom: number | undefined;
  if (starts && 'why' in starts) notes.push(`Start time not taken: ${starts.why}.`);
  else if (starts) {
    endFrom = starts.at;
    if (starts.ok) {
      time('startTime', starts.reading.start, starts.words);
      if (starts.reading.end) time('endTime', starts.reading.end, starts.words);
      else endFrom = ends && 'at' in ends && ends.at === starts.at ? starts.at : undefined;
    } else {
      askTime('startTime', starts);
      if (!starts.readings.some((t) => t.end) && !(ends && 'at' in ends && ends.at === starts.at))
        endFrom = undefined;
    }
  }
  if (ends && 'why' in ends) {
    if (endFrom === undefined) notes.push(`End time not taken: ${ends.why}.`);
  } else if (ends && ends.at !== endFrom) {
    const range = ends.ok ? ends.reading.end !== undefined : ends.readings.some((t) => t.end);
    if (!ends.ok) askTime(range ? 'startTime' : 'endTime', ends);
    else if (ends.reading.end) {
      if (!starts) time('startTime', ends.reading.start, ends.words);
      time('endTime', ends.reading.end, ends.words);
    } else time('endTime', ends.reading.start, ends.words);
  }

  // ---- where ----
  const city = insideAName(span(x.city), [x.venue_name, x.co_host, x.speaker_name]);
  if (city) {
    if (e?.city && same(e.city, city)) already(`the city, ${e.city}`);
    else
      add({
        key: 'city',
        span: city,
        value: city,
        display: `city: ${city}`,
        ...(e?.city ? { replaces: e.city } : {}),
      });
  }
  const venueName = span(x.venue_name);
  let venueOrg: Organisation | null = c.venue;
  if (venueName) {
    const existing = organisationNamed(c.organisations, venueName) ?? null;
    if (c.venue && existing?._id === c.venue._id) {
      if (saysNoLonger(venueName))
        add({
          key: 'venue',
          span: venueName,
          value: c.venue.name,
          refId: c.venue._id,
          display: `venue: ${c.venue.name} (already on the record)`,
        });
      else already(`the venue, ${c.venue.name}`);
    } else {
      venueOrg = existing;
      add({
        key: 'venue',
        span: venueName,
        value: existing?.name ?? venueName,
        display: existing
          ? `venue: ${existing.name} (the stored organisation)`
          : `venue: ${venueName} (not stored yet)`,
        ...(existing ? { refId: existing._id } : newOrg(venueName, (id) => c.venue?._id === id)),
        ...(c.venue ? { replaces: c.venue.name } : {}),
      });
    }
  }
  if (venueName && fields.some((f) => f.key === 'venue'))
    offerNotesLines(
      venueName,
      [venueName, ...(venueOrg ? [venueOrg.name, ...(venueOrg.aliases ?? [])] : [])],
      'the venue',
    );
  const address = span(x.venue_address);
  if (address) {
    if (!venueName && !c.venue)
      notes.push(`Address "${address}" not taken: the note names no venue and the event has none.`);
    else if (venueOrg?.address && same(venueOrg.address, address)) already(`the venue's address`);
    else
      add({
        key: 'venueAddress',
        span: address,
        value: address,
        display: `venue address: ${address} (on the organisation, for all its events)`,
        ...(venueOrg?.address ? { replaces: venueOrg.address } : {}),
      });
  }
  const contactName = span(x.venue_contact_name);
  if (contactName) {
    if (!venueName && !c.venue)
      notes.push(`"${contactName}" not taken as the venue's contact: there is no venue.`);
    else if (venueOrg?.contacts.some((p) => same(p.name, contactName)))
      already(`${contactName} as a contact at the venue`);
    else
      add({
        key: 'venueContactName',
        span: contactName,
        value: contactName,
        display: `contact at the venue: ${contactName}`,
      });
  }
  const online = span(x.online);
  if (online) {
    if (e?.venue?.mode === 'virtual') already('the event is online');
    else
      add({
        key: 'online',
        span: online,
        value: 'virtual',
        display: 'the event is online (venue: Virtual)',
        ...(e?.venue?.mode ? { replaces: e.venue.mode } : {}),
      });
  }
  const capacity = span(x.capacity);
  if (capacity) {
    const n = parseCount(capacity);
    const values = n.ok ? [n.value] : (n.alternatives ?? []);
    const [value] = values;
    if (value === undefined) notes.push(`Capacity not taken: ${n.ok ? '' : n.why}.`);
    else if (e?.capacity && values.includes(e.capacity.value))
      already(
        `capacity ${String(e.capacity.value)}${values.length > 1 ? ` (one reading of "${capacity}")` : ''}`,
      );
    else
      add({
        key: 'capacity',
        span: capacity,
        value: String(value),
        display: `capacity: ${String(value)}`,
        ...oneOf(values, String),
        ...(values.length === 1 && isUnlikelyCapacity(value, venueOrg?.capacity)
          ? { unlikely: true }
          : {}),
        ...(e?.capacity ? { replaces: String(e.capacity.value) } : {}),
      });
  }

  // ---- with whom ----
  const coHost = span(x.co_host);
  if (coHost) {
    const org = organisationNamed(c.organisations, coHost);
    const otherIds = (e?.coHostOrganisationIds ?? []).filter((id) => id !== org?._id);
    const others = otherIds.map((id) => c.organisations.find((o) => o._id === id)?.name ?? id);
    if (org && e?.coHostOrganisationIds.includes(org._id)) {
      // M8: named beside a negation, it is not "already on the record": it is asked, and No longer retracts it.
      if (saysNoLonger(coHost))
        add({
          key: 'coHost',
          span: coHost,
          value: org.name,
          refId: org._id,
          display: `co-host: ${org.name} (already on the record)`,
        });
      else already(`${org.name} as a co-host`);
    } else {
      add({
        key: 'coHost',
        span: coHost,
        value: org?.name ?? coHost,
        display: org ? `co-host: ${org.name}` : `co-host: ${coHost} (not stored yet)`,
        ...(org
          ? { refId: org._id }
          : newOrg(coHost, (id) => e?.coHostOrganisationIds.includes(id) ?? false)),
        ...listOf(others),
        ...(otherIds.length > 0 ? { listOtherIds: otherIds } : {}),
      });
      // M8: the note says it replaces them: each one that goes is its own line, before Write.
      const added = fields.at(-1);
      if (added?.listMode === 'replace') fields.push(...coHostsReplaced(added, false));
      offerNotesLines(
        coHost,
        [coHost, ...(org ? [org.name, ...(org.aliases ?? [])] : [])],
        'the co-host',
      );
    }
  }
  const food = span(x.food);
  if (food) {
    const f = parseFood(food);
    if (f.ok) {
      const current = e?.listing?.foodProvided;
      if (current === f.value) already(`food ${f.value ? 'provided' : 'not provided'}`);
      else
        add({
          key: 'foodProvided',
          span: food,
          value: String(f.value),
          display: `food and drinks provided: ${f.value ? 'yes' : 'no'}`,
          ...(current !== undefined ? { replaces: current ? 'yes' : 'no' } : {}),
        });
    } else notes.push(`"${food}" does not say whether food is provided: not taken.`);
  }

  // ---- the speaker ----
  // A photo's caption may be a name and little else: a stored speaker it names outright is that speaker.
  const inCaption = c.photo
    ? c.speakers.filter((s) => verbatimIn(s.name, note)).map((s) => s.name)
    : [];
  // "talk 2, speakers A and B": read in code. One field a speaker, so each can be left out.
  const retracted = (name: string): boolean =>
    (given.no_longer ?? []).some((r) => retractionCue(r.words) && sameName(r.name, name));
  const onEventIds = new Set((e?.speakers ?? []).map((t) => t.speakerId));
  const statusOf = (s: Speaker | undefined) =>
    e ? s?.perEvent.find((p) => p.eventId === e._id)?.status : undefined;
  const declined = (id: string): boolean =>
    statusOf(c.speakers.find((s) => s._id === id)) === 'declined';
  const nameOf = (id: string): string => c.speakers.find((s) => s._id === id)?.name ?? id;
  const current = numberedTalks(e?.runOfShow ?? [], declined);
  const hasOne = new Set<string>();
  const assigned: string[] = [];
  const talkOf = new Map<string, { talk: number; ids: string[]; names: string[] }>();
  /** Who each talk leaves unconfirmed: said at the end, without the one this note confirms. */
  const unconfirmed: { talk: number; names: string[] }[] = [];
  /** Every span the model gave: each is a field below, already on the record, or refused with its reason. */
  const spans = Object.values({ ...x, no_longer: null }).filter((s): s is string => s !== null);
  // After "speakers", a bare name behind a comma is another speaker, whatever the model called it.
  const known =
    x.speaker_name && verbatimIn(x.speaker_name, note) ? x.speaker_name.trim() : undefined;
  const numbered = talkAssignments(plain, known);
  const isSpeaker =
    affiliationSpan !== undefined &&
    affiliation !== undefined &&
    'values' in affiliation &&
    !affiliation.clear &&
    (numbered.some((a) => a.several) || c.speakers.some((s) => same(s.name, affiliationSpan)));
  const theirs = isSpeaker ? undefined : affiliation;
  if (isSpeaker) refused.add(affiliationSpan);
  for (const a of theirs && affiliationSpan
    ? talkAssignments(without(plain, affiliationSpan), known)
    : numbered) {
    const talkN = `talk ${String(a.talk)}`;
    // One word that goes on in small letters is the start of a phrase, not a name.
    const [only = ''] = a.names;
    const phrase =
      a.names.length === 1 &&
      !/\s/.test(only) &&
      /^\p{Ll}/u.test(a.rest) &&
      !speakerCalled(only, c.speakers, onEventIds) &&
      unreadRuns(`${only} ${a.rest}`, spans).length > 0;
    if (phrase) a.names = [];
    readHere.push(...a.names);
    if (a.before && !a.before.includes('…')) beforeBy.push(a.before);
    const people = a.names.flatMap((name) => {
      if (retracted(name)) return [];
      const sp = speakerCalled(name, c.speakers, onEventIds);
      const why = hasOne.has(foldName(sp?.name ?? name))
        ? 'this note already gives them a talk'
        : !sp && isRole(name)
          ? 'a role, not a person'
          : !sp && !/\s/.test(name)
            ? 'not a stored speaker; write the full name'
            : statusOf(sp) === 'declined'
              ? 'they declined this event'
              : undefined;
      if (why) {
        notes.push(`${talkN}: ${sp?.name ?? `"${name}"`} not taken: ${why}.`);
        return [];
      }
      hasOne.add(foldName(sp?.name ?? name));
      assigned.push(name);
      return [{ name, sp }];
    });
    const now = current[a.talk - 1]?.speakerIds ?? [];
    if (people.length === 0) continue;
    for (const { name } of people)
      talkOf.set(foldName(name), {
        talk: a.talk,
        ids: people.flatMap((p) => (p.sp ? [p.sp._id] : [])),
        names: people.map((p) => p.sp?.name ?? p.name),
      });
    const maybe = (p: { name: string; sp: Speaker | undefined }): boolean =>
      !p.sp && a.unsure.includes(p.name) && !(known && same(p.name, known));
    unconfirmed.push({
      talk: a.talk,
      names: people
        .filter((p) => !isConfirmedStatus(statusOf(p.sp)) && !maybe(p))
        .map((p) => p.sp?.name ?? p.name),
    });
    if (now.length === people.length && people.every((p, i) => p.sp?._id === now[i])) {
      already(`${talkN} with ${now.map(nameOf).join(' and ')}`);
      continue;
    }
    const leaving = now.filter((id) => !people.some((p) => p.sp?._id === id));
    people.forEach(({ name, sp }, i) => {
      const from = sp && current.find((t) => t.number !== a.talk && t.speakerIds.includes(sp._id));
      add({
        key: 'talkSpeaker',
        talk: a.talk,
        span: name,
        value: sp?.name ?? name,
        display: `${talkN}, speaker: ${sp?.name ?? name}${sp ? '' : ' (a new speaker, no address)'}${from ? ` (now on talk ${String(from.number)})` : ''}`,
        ...(sp ? { refId: sp._id } : {}),
        ...(maybe({ name, sp }) ? { doubt: 'speaker' as const } : {}),
        ...(i === 0 && leaving.length > 0 ? { replaces: leaving.map(nameOf).join(' and ') } : {}),
      });
    });
  }
  const speakerName =
    span(x.speaker_name) ??
    (inCaption.length === 1 ? inCaption[0] : undefined) ??
    (title || theirs ? assigned[0] : undefined);
  /** One talk has one title, on whichever of its speakers it was put: `team` are its stored speakers. */
  const proposeTitle = (
    team: readonly string[],
    own: Pick<ProposedField, 'refId' | 'about'>,
    talk?: { talk: number; names: string[] },
  ) => {
    if (!title || !titleSpan) return;
    const members = team.flatMap((id) => (e?.speakers ?? []).filter((t) => t.speakerId === id));
    const holder = members.find((t) => t.title);
    if (holder?.title === title.value) {
      already(`the title "${title.value}"`);
      return;
    }
    const short = members.find((t) => t.displayTitle)?.displayTitle;
    add({
      key: 'talkTitle',
      ...(holder ? { refId: holder.speakerId } : own),
      span: titleSpan,
      value: title.value,
      // Kept on one of them, and it is the title of all who give the talk: said.
      display:
        talk && talk.names.length > 1
          ? `title of talk ${String(talk.talk)} (${talk.names.join(' and ')}): ${title.value}`
          : `talk title: ${title.value}`,
      ...(title.clear ? {} : { doubt: 'topic' as const }),
      ...(holder?.title ? { replaces: holder.title } : {}),
      ...(short ? { consequences: [`The slide keeps its short title, "${short}".`] } : {}),
    });
  };
  if (speakerName) {
    // Given a talk by this note: that puts them on the event, and what else it says about them follows by name.
    const hasTalk = assigned.some((n) => same(n, speakerName));
    const whose = hasTalk ? { about: speakerName } : {};
    const sp = hasTalk
      ? speakerCalled(speakerName, c.speakers, onEventIds)
      : c.speakers.find((s) => same(s.name, speakerName));
    const onRecord = sp && (e?.speakers ?? []).some((t) => t.speakerId === sp._id);
    if (onRecord && saysNoLonger(speakerName))
      add({
        key: 'speaker',
        span: speakerName,
        value: sp.name,
        refId: sp._id,
        display: `speaker: ${sp.name} (already on the record)`,
      });
    else if (hasTalk) {
      // Its own field, above.
    } else if (onRecord) already(`${sp.name} as a speaker`);
    else
      add({
        key: 'speaker',
        span: speakerName,
        value: sp?.name ?? speakerName,
        display: sp
          ? `speaker: ${sp.name} (the stored speaker), added to this event`
          : `speaker: ${speakerName} (a new speaker, no address), added to this event`,
        ...(sp ? { refId: sp._id } : {}),
        ...listOf(
          (e?.speakers ?? [])
            .filter((t) => t.speakerId !== sp?._id)
            .map((t) => c.speakers.find((x) => x._id === t.speakerId)?.name ?? t.speakerId),
        ),
      });
    const confirmedSpan = span(x.speaker_confirmed);
    if (confirmedSpan) {
      const status = sp?.perEvent.find((p) => e && p.eventId === e._id)?.status;
      if (status === undefined || SPEAKER_TRANSITIONS[status].includes('confirmed'))
        add({
          key: 'speakerConfirmed',
          ...whose,
          span: confirmedSpan,
          value: 'confirmed',
          display: `${sp?.name ?? speakerName}: confirmed for this event`,
          ...(status ? { replaces: status } : {}),
          ...(sp ? { refId: sp._id } : {}),
        });
      else if (['confirmed', 'abstract_received', 'slides_received', 'thanked'].includes(status))
        already(`${sp?.name ?? speakerName} confirmed (status: ${status})`);
      else
        notes.push(
          `${sp?.name ?? speakerName} not confirmed: their status for this event is "${status}", which cannot go to confirmed (${status === 'idea' ? 'invite them first' : 'their pipeline says so'}).`,
        );
    }
    const talk = sp ? (e?.speakers ?? []).find((t) => t.speakerId === sp._id) : undefined;
    const duration = span(x.talk_duration);
    if (duration) {
      const m = parseMinutes(duration);
      const values = m.ok ? [m.value] : (m.alternatives ?? []);
      const [value] = values;
      const has = talk?.durationMinutes;
      if (value === undefined) notes.push(`Duration not taken: ${m.ok ? '' : m.why}.`);
      else if (has !== undefined && values.includes(has))
        already(
          `a ${String(has)}-minute talk${values.length > 1 ? ` (one reading of "${duration}")` : ''}`,
        );
      else
        add({
          key: 'talkDuration',
          ...whose,
          ...(sp ? { refId: sp._id } : {}),
          span: duration,
          value: String(value),
          display: `talk length: ${String(value)} minutes`,
          ...oneOf(values, (v, i) => (m.ok ? undefined : m.labels?.[i]) ?? `${String(v)} minutes`),
          ...(talk?.durationMinutes !== undefined
            ? { replaces: `${String(talk.durationMinutes)} minutes` }
            : {}),
        });
    }
    const language = span(x.talk_language);
    if (language) {
      const value = language.replace(/^in\s+/i, '');
      if (talk?.language && same(talk.language, value)) already(`the talk in ${value}`);
      else
        add({
          key: 'talkLanguage',
          ...whose,
          ...(sp ? { refId: sp._id } : {}),
          span: language,
          value,
          display: `talk language: ${value}`,
          ...(talk?.language ? { replaces: talk.language } : {}),
        });
    }
    const inNote = talkOf.get(foldName(speakerName));
    const stored = current.find((t) => sp && t.speakerIds.includes(sp._id));
    proposeTitle(
      inNote?.ids ?? stored?.speakerIds ?? (sp ? [sp._id] : []),
      { ...whose, ...(sp ? { refId: sp._id } : {}) },
      inNote ?? (stored && { talk: stored.number, names: stored.speakerIds.map(nameOf) }),
    );
    if (theirs && 'why' in theirs)
      notes.push(`"${affiliationSpan ?? ''}" not taken as role and company: ${theirs.why}.`);
    else if (theirs && affiliationSpan) {
      const has = talk?.affiliation;
      const [value = ''] = theirs.values;
      if (has && theirs.values.some((v) => same(v, has)))
        already(`${sp?.name ?? speakerName}, ${has}`);
      else
        add({
          key: 'speakerAffiliation',
          ...whose,
          ...(sp ? { refId: sp._id } : {}),
          span: affiliationSpan,
          value,
          display: `${sp?.name ?? speakerName}, role and company: ${value}`,
          ...(theirs.values.length > 1
            ? { alternatives: theirs.values.map((v) => ({ value: v, display: v })) }
            : {}),
          ...(theirs.clear ? {} : { doubt: 'company' as const }),
          ...(has ? { replaces: has } : {}),
        });
    }
    if (c.photo && assigned.length > 1)
      notes.push(
        'The photo is not taken: this note names more than one speaker. Send it again as "photo of ...".',
      );
    else if (c.photo)
      add({
        key: 'speakerPhoto',
        ...whose,
        ...(sp ? { refId: sp._id } : {}),
        span: speakerName,
        value: c.photo,
        display: `the photo you sent, as the photo of ${sp?.name ?? speakerName}`,
        ...(talk?.photo ? { replaces: `the one stored ${talk.photo.addedAt.slice(0, 10)}` } : {}),
      });
  } else {
    // "The title of talk 1 is ...": the talk's own speakers, when it has any.
    const [n] = talksNumbered(note);
    const team = n && !manyTalks ? current[Number(n) - 1]?.speakerIds : undefined;
    const [first] = team ?? [];
    if (title && team && first)
      proposeTitle(team, { refId: first }, { talk: Number(n), names: team.map(nameOf) });
    else if (title)
      notes.push(
        `Title "${title.value}" not taken: there is no speaker to put it on. Name the speaker in the note.`,
      );
    if (x.speaker_confirmed || x.talk_duration || x.talk_language || theirs)
      notes.push(
        "A talk detail without a speaker's name: not taken. Name the speaker in the note.",
      );
    if (c.photo)
      notes.push(
        'The photo is not taken: its caption names no one speaker. Send it again with their name.',
      );
  }

  // ---- contact details: found in code, never by the model ----
  const people = [contactName, speakerName].filter((p): p is string => p !== undefined);
  for (const d of findContactDetails(note)) {
    const value = normaliseDetail(d.kind, d.span);
    if ((e?.contactDetails ?? []).some((k) => k.kind === d.kind && k.value === value)) {
      already(`${d.kind} ${value}`);
      continue;
    }
    const about = people.length === 1 ? people[0] : undefined;
    // The same person's other address or number of the same kind: this one joins it or replaces it.
    const theirs = about
      ? (e?.contactDetails ?? [])
          .filter((k) => k.kind === d.kind && k.about !== undefined && same(k.about, about))
          .map((k) => k.value)
      : [];
    add({
      key: 'contactDetail',
      span: d.span,
      value,
      display: `${d.kind}: ${value}${about ? ` (${about})` : ''}, kept on the event with your note as its source`,
      ...(about ? { about } : {}),
      ...listOf(theirs),
    });
  }

  if (PROSE_WORDS.test(note)) notes.push(PROSE_REFUSAL);

  // ---- M8: what the note says is no longer so ----
  const items = (x.no_longer ?? []).filter((r) => {
    if (verbatimIn(r.name, note) && verbatimIn(r.words, note)) return true;
    notes.push(`"${r.words}" is not in your note as written: not taken.`);
    return false;
  });
  // A name the model ALSO put in a field, in words that say it is no longer so: a retraction, not asked, not added.
  for (const item of items.filter((r) => retractionCue(r.words))) {
    const same = fields.filter((f) => namesTheSame(f, item));
    const spans = new Set(same.map((f) => f.span));
    for (let i = fields.length - 1; i >= 0; i--) {
      const f = fields[i];
      if (f && (same.includes(f) || (f.key === 'notesLineRemoved' && spans.has(f.span))))
        fields.splice(i, 1);
    }
  }
  const confirmedHere = fields.some((f) => f.key === 'speakerConfirmed') ? speakerName : undefined;
  for (const { talk, names } of unconfirmed) {
    const waiting = stillUnconfirmed(
      talk,
      names.filter((n) => !(confirmedHere && same(n, confirmedHere))),
    );
    if (waiting) notes.push(waiting);
  }
  const r = retract(
    note,
    items,
    {
      ...(e ? { event: e } : {}),
      venue: c.venue,
      organisations: c.organisations,
      speakers: c.speakers,
      timeZone: c.timeZone,
      ...(c.waitingDrafts ? { waitingDrafts: c.waitingDrafts } : {}),
    },
    fields,
  );
  fields.push(...r.fields);
  notes.push(...r.notes);

  // 16 Dec: a value whose clause says "not", "no longer", "only", "instead"... is held, and asked. A retraction is
  // not: its cue is what it says.
  for (const f of fields) {
    if (f.retracts !== undefined) continue;
    const cue = negationCue(f.key === 'talkTitle' ? note : plain, f.span, PARSER_READS[f.key]);
    if (cue) f.heldFor = cue;
  }

  // ---- what nothing above read: said, never lost in silence (unread.ts) ----
  const ofEvent = c.organisations.filter(
    (o) => o._id === c.venue?._id || e?.coHostOrganisationIds.includes(o._id),
  );
  const runs = unreadRuns(note, [
    ...spans.filter((s) => !refused.has(s)),
    ...readHere,
    ...fields.map((f) => f.span),
    ...findContactDetails(note).map((d) => d.span),
    ...items.flatMap((i) => [i.name, i.words]),
    // What says which event the note is about was read, too.
    ...(e ? [e.title, ...(e.aliases ?? [])] : []),
    ...ofEvent.flatMap((o) => [o.name, ...(o.aliases ?? [])]),
    ...inCaption,
  ]);
  const short = beforeBy.filter((b) => !runs.some((run) => b.includes(run) || run.includes(b)));
  for (const run of [...runs, ...short]) if (!PROSE_WORDS.test(run)) notes.push(notRead(run));
  return { fields, notes, ...(r.questions ? { questions: r.questions } : {}) };
}
