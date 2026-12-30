import type { ShownFact } from '../domain/event.schema.js';
import { utcToLocal } from './local-time.js';
import { isConfirmed, speakerName, type RecordContext } from './record-view.js';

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

/** Long prose and file paths are named, never printed. */
const printable = (v: string): boolean => v.length <= 60 && !v.startsWith('private/');

/** What differs, one line each: "start time: 18:00 -> 18:30", "speaker added: Ana Ferreira". Empty: nothing does. */
export function changedFacts(shown: readonly ShownFact[], now: readonly ShownFact[]): string[] {
  const was = new Map(shown.map((f) => [f.key, f]));
  const is = new Map(now.map((f) => [f.key, f]));
  /** A speaker who came or went is one change, not one per field of their talk. */
  const speakerMoved = (key: string): boolean => {
    const person = /^(speakers\.[^.]+)\./.exec(key)?.[1];
    return person !== undefined && was.has(person) !== is.has(person);
  };
  const out: string[] = [];
  for (const key of new Set([...was.keys(), ...is.keys()])) {
    if (speakerMoved(key)) continue;
    const a = was.get(key);
    const b = is.get(key);
    if (a?.value === b?.value) continue;
    const label = (b ?? a)?.label ?? key;
    const value = (b ?? a)?.value ?? '';
    if (a && b)
      out.push(
        printable(a.value) && printable(b.value)
          ? `${label}: ${a.value} -> ${b.value}`
          : `${label}: changed`,
      );
    else out.push(`${label} ${b ? 'added' : 'removed'}${printable(value) ? `: ${value}` : ''}`);
  }
  return out;
}
