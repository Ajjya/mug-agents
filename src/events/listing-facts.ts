import type { ChatOutput, ShownFact } from '../domain/event.schema.js';
import { utcToLocal } from './local-time.js';
import {
  isConfirmed,
  isDeclined,
  registrationLink,
  segmentLine,
  speakerName,
  type RecordContext,
} from './record-view.js';
import { isSkipped } from './talk-order.js';

/**
 * What the Luma page shows, fact by fact, as the record has it now. Kept with the page when its text is written
 * (`shown`), and compared with the record from then on: any difference means the page is out of date.
 *
 * Several of these do not live on the event (the venue's address, a speaker's name, their confirmation), so comparing
 * is the only way that catches them all: nothing has to remember to flag the page.
 *
 * Left out on purpose, so a change to them does not touch the page: the registration link (it IS the page), capacity,
 * city, the deck's short titles, the run of show, the notes, the venue's contact and arrival time, and anything about a
 * speaker who is not confirmed.
 */
export function listingFacts(ctx: RecordContext): ShownFact[] {
  const e = ctx.event;
  const l = e.listing ?? {};
  const out: ShownFact[] = [];
  const add = (key: string, label: string, value: string | number | boolean | undefined): void => {
    if (value === undefined || value === '') return;
    out.push({
      key,
      label,
      value: typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value),
    });
  };
  add('title', 'title', e.title);
  add('date', 'date', e.date ? utcToLocal(e.date, ctx.timeZone).day : undefined);
  add('startTime', 'start time', e.startTime);
  add('endTime', 'end time', e.endTime);
  if (e.venue?.mode === 'virtual') add('venue', 'venue', 'online');
  else if (ctx.venue) {
    add('venue', 'venue', ctx.venue.name);
    add('venueAddress', 'venue address', ctx.venue.address);
  }
  for (const o of ctx.coHosts) add(`coHosts.${o._id.toLowerCase()}`, 'co-host', o.name);
  add('headline', 'headline', l.headline);
  add('description', 'description', l.description);
  add('outro', 'closing text', l.outro);
  add('free', 'free entry', l.free);
  add('foodProvided', 'food and drinks', l.foodProvided);
  add('registrationRestricted', 'registered people only', l.registrationRestricted);
  add('registrationNotice', 'registration notice', l.registrationNotice);
  add('speakerFormUrl', 'speaker form link', l.speakerFormUrl);
  add('communityPageUrl', 'community page link', l.communityPageUrl);
  for (const t of (e.speakers ?? []).filter((x) => isConfirmed(ctx, x))) {
    const id = t.speakerId.toLowerCase();
    const who = speakerName(ctx, id);
    const k = `speakers.${id}`;
    add(k, 'speaker', who);
    add(`${k}.affiliation`, `${who}: affiliation`, t.affiliation);
    add(`${k}.title`, `${who}: title`, t.title);
    add(`${k}.abstract`, `${who}: abstract`, t.abstract);
    add(`${k}.aboutTheAuthor`, `${who}: about the author`, t.aboutTheAuthor);
    add(`${k}.language`, `${who}: language`, t.language);
    add(`${k}.duration`, `${who}: duration`, t.durationMinutes);
    add(`${k}.linkedin`, `${who}: LinkedIn`, ctx.speakers.get(id)?.handles.linkedin);
    add(`${k}.photo`, `${who}: photo`, t.photo?.path);
  }
  return out;
}

/**
 * What a chat writes a text from: what the page shows, and three the page does not have: the link people register at (it is
 * the page), the run of show, for the MC script, and, once it is known, how many came, for the thank-you post.
 */
export function postFacts(ctx: RecordContext): ShownFact[] {
  const link = registrationLink(ctx.event);
  const came = ctx.event.outcome?.attendance;
  // As everywhere in the facts: nobody who is not confirmed is named.
  const order = runOfShowLines(ctx, 'unnamed').join('; ');
  return [
    ...listingFacts(ctx),
    ...(link ? [{ key: REGISTRATION, label: 'registration link', value: link }] : []),
    ...(order ? [{ key: RUN_OF_SHOW, label: 'run of show', value: order }] : []),
    ...(came === undefined ? [] : [{ key: ATTENDANCE, label: 'attendance', value: String(came) }]),
  ];
}
const REGISTRATION = 'registrationLink';
const ATTENDANCE = 'attendance';
const RUN_OF_SHOW = 'runOfShow';

/** The segments in their order, without a declined speaker's; one who is not confirmed is marked, or not named. */
export const runOfShowLines = (
  ctx: RecordContext,
  unconfirmed: 'marked' | 'unnamed' = 'marked',
): string[] =>
  (ctx.event.runOfShow ?? [])
    .filter((r) => !isSkipped(r, (id) => isDeclined(ctx, id)))
    .map((r) => segmentLine(ctx, r, unconfirmed));

/** What is said on the page to register, or about the page itself: nobody reads it out on the evening. */
const NOT_SAID =
  /^(?:headline|description|outro|free|registrationRestricted|registrationNotice|registrationLink|speakerFormUrl|communityPageUrl|speakers\.[^.]+\.(?:linkedin|photo))$/;
/** A thank-you says when, where, with whom and who spoke about what. Not how to register, or what a page said before. */
const THANKED =
  /^(?:title|date|venue|attendance|coHosts\..+|speakers\.[^.]+(?:\.(?:affiliation|title|linkedin))?)$/;

/** The ones a text can be wrong about: a post about one speaker has nothing of another's talk, the page not its own link. */
export function factsOf(
  t: { output: ChatOutput; speakerId?: string | undefined },
  facts: readonly ShownFact[],
): ShownFact[] {
  const own = `speakers.${(t.speakerId ?? '').toLowerCase()}`;
  return facts.filter((f) => {
    if (t.output === 'thank_you_post') return THANKED.test(f.key);
    if (f.key === ATTENDANCE) return false;
    if (t.output === 'mc_script') return !NOT_SAID.test(f.key);
    if (f.key === RUN_OF_SHOW) return false;
    if (t.output === 'listing') return f.key !== REGISTRATION;
    return (
      t.output === 'announcement' ||
      !f.key.startsWith('speakers.') ||
      f.key === own ||
      f.key.startsWith(`${own}.`)
    );
  });
}

export interface FactChange {
  key: string;
  label: string;
  /** Whole, however long. Null: it was not there. */
  was: string | null;
  /** Null: it is gone. */
  now: string | null;
}

/** What differs, fact by fact. */
export function factChanges(shown: readonly ShownFact[], now: readonly ShownFact[]): FactChange[] {
  const was = new Map(shown.map((f) => [f.key, f]));
  const is = new Map(now.map((f) => [f.key, f]));
  /** A speaker who came or went is one change, not one per field of their talk. */
  const speakerMoved = (key: string): boolean => {
    const person = /^(speakers\.[^.]+)\./.exec(key)?.[1];
    return person !== undefined && was.has(person) !== is.has(person);
  };
  const out: FactChange[] = [];
  for (const key of new Set([...was.keys(), ...is.keys()])) {
    if (speakerMoved(key)) continue;
    const a = was.get(key);
    const b = is.get(key);
    if (a?.value === b?.value) continue;
    out.push({
      key,
      label: (b ?? a)?.label ?? key,
      was: a?.value ?? null,
      now: b?.value ?? null,
    });
  }
  return out;
}

/** Long prose and file paths are named, never printed. */
const printable = (v: string): boolean => v.length <= 60 && !v.startsWith('private/');

/** The same, one line each: "start time: 18:00 -> 18:30", "speaker added: Ana Ferreira". Empty: nothing differs. */
export function changedFacts(shown: readonly ShownFact[], now: readonly ShownFact[]): string[] {
  return factChanges(shown, now).map(({ label, was, now: is }) => {
    if (was !== null && is !== null)
      return printable(was) && printable(is) ? `${label}: ${was} -> ${is}` : `${label}: changed`;
    const value = is ?? was ?? '';
    return `${label} ${is === null ? 'removed' : 'added'}${printable(value) ? `: ${value}` : ''}`;
  });
}
