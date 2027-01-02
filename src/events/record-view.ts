import type { MissingFile } from './needed-files.js';
import type { ContactLite } from './people.js';
import type {
  ExpenseLine,
  Event,
  EventSpeaker,
  FieldSource,
  ImageSource,
  PersonRef,
  RunOfShowItem,
  RunnerRef,
} from '../domain/event.schema.js';
import type { Organisation } from '../domain/organisation.schema.js';
import type { Speaker, SpeakerStatus } from '../domain/speaker.schema.js';
import { utcToLocal, weekdayName } from './local-time.js';
import { noReceiptNote } from './expense-guards.js';
import { centsToText, expenseTotals } from './expense-rules.js';
import { isSkipped, segmentSpeakers } from './talk-order.js';

/**
 * M5: the record, read. Three views, all code, no model:
 *  - `activationForm`: what the MUG New Event Activation Form asks, in the form's own order (`event show` prints it
 *    first, so it can be transcribed today);
 *  - `renderBrief`: the record as the document the organiser used to keep (§1a);
 *  - `missing` lives in readiness.ts: each output's state (blocked, ready, done) from its preconditions.
 */

export interface RecordContext {
  event: Event;
  venue: Organisation | null;
  coHosts: Organisation[];
  /** Every speaker the record refers to (talks, presenters), by id. */
  speakers: Map<string, Speaker>;
  /** Every contact the record refers to (runBy, presenter, venue contact), by id. */
  contacts: Map<string, ContactLite>;
  organiser: { name?: string; email?: string };
  /** Config EVENT_CITY: the city of an event whose record names none. Read it through `cityOf`. */
  defaultCity?: string;
  timeZone: string;
  /** The files outputs need that are not on this machine (needed-files.ts). Absent: not looked at. */
  missingFiles?: readonly MissingFile[];
  /** The deck as it is now, looked at when an image on the record was drawn from it. Null: gone. Absent: not known. */
  deck?: { sha256: string; modifiedAt: string } | null;
}

/** Has the deck moved on since this image was drawn from it? Undefined: not known. */
export const deckMoved = (ctx: RecordContext, from: ImageSource): boolean | undefined =>
  ctx.deck === undefined ? undefined : ctx.deck?.sha256 !== from.deckSha256;

/** "02-opening.png, from your own edit of the deck (saved 2027-01-10 09:02, a1b2c3d4e5f6); the deck has changed since". */
export function imageSourceLine(ctx: RecordContext, from: ImageSource): string {
  const when = (iso: string): string => {
    const l = utcToLocal(iso, ctx.timeZone);
    return `${l.day} ${l.time}`;
  };
  const moved = deckMoved(ctx, from);
  return `${from.slide}, from ${from.deckBy === 'build' ? 'the deck as it was built' : 'your own edit of the deck'} (saved ${when(from.deckModifiedAt)}, ${from.deckSha256.slice(0, 12)}); ${
    moved === undefined
      ? 'the deck cannot be read now'
      : !moved
        ? 'the deck is still that one'
        : ctx.deck
          ? `the deck has changed since (saved ${when(ctx.deck.modifiedAt)}, ${ctx.deck.sha256.slice(0, 12)})`
          : 'the deck is not there any more'
  }`;
}

/** The city of the event: the record's own, or else the configured one. */
export const cityOf = (ctx: RecordContext): string | undefined => ctx.event.city ?? ctx.defaultCity;

/**
 * Where people register: the link written on the record, or else the published Luma page. Publishing the page stores
 * its address with what was produced, not in the listing, so whatever needs the link must read it through this.
 */
export const registrationLink = (e: Event): string | undefined =>
  e.listing?.registrationUrl ?? e.produced?.find((p) => p.output === 'listing')?.url;

const CONFIRMED: readonly SpeakerStatus[] = [
  'confirmed',
  'abstract_received',
  'slides_received',
  'thanked',
];

const lc = (s: string): string => s.toLowerCase();

export function statusFor(sp: Speaker | undefined, eventId: string): SpeakerStatus | undefined {
  return sp?.perEvent.find((p) => lc(p.eventId) === lc(eventId))?.status;
}

/** A talk on the record counts as confirmed when its speaker's status for this event says so: never a flag here. */
export function isConfirmed(ctx: RecordContext, t: EventSpeaker): boolean {
  return isConfirmedStatus(statusFor(ctx.speakers.get(lc(t.speakerId)), ctx.event._id));
}

export const isConfirmedStatus = (s: SpeakerStatus | undefined): boolean =>
  s !== undefined && CONFIRMED.includes(s);

/**
 * M8: a speaker declined for this event (a note said they dropped out, or `speakers remove`). Their talk stays on the
 * record, but they are left out of everything published or made from the run of show, and readiness skips them.
 */
export function isDeclined(ctx: RecordContext, speakerId: string): boolean {
  return statusFor(ctx.speakers.get(lc(speakerId)), ctx.event._id) === 'declined';
}

/** The event's talks whose speaker is not declined: the ones outputs and readiness consider. */
export function activeTalks(ctx: RecordContext): EventSpeaker[] {
  return (ctx.event.speakers ?? []).filter((t) => !isDeclined(ctx, t.speakerId));
}

export function speakerName(ctx: RecordContext, id: string): string {
  return ctx.speakers.get(lc(id))?.name ?? `(unknown speaker ${id})`;
}

export function personName(ctx: RecordContext, ref: PersonRef | RunnerRef | undefined): string {
  if (!ref) return '(nobody)';
  if ('organiser' in ref && ref.organiser)
    return ctx.organiser.name ?? 'the organiser (config ORGANISER_NAME is not set)';
  if (ref.contactId !== undefined)
    return ctx.contacts.get(lc(ref.contactId))?.name ?? `(unknown contact ${ref.contactId})`;
  if ('speakerId' in ref && ref.speakerId !== undefined) return speakerName(ctx, ref.speakerId);
  return ref.name ?? '(nobody)';
}

export const isFreeText = (ref: PersonRef | RunnerRef | undefined): boolean =>
  ref !== undefined && ref.name !== undefined;

function localDay(ctx: RecordContext): { day: string; time: string } | undefined {
  return ctx.event.date ? utcToLocal(ctx.event.date, ctx.timeZone) : undefined;
}

// ---- A: the activation form, in its own order ----------------------------------------------------

interface FormLine {
  label: string;
  value: string | undefined;
}

export function activationForm(ctx: RecordContext): FormLine[] {
  const e = ctx.event;
  const day = localDay(ctx);
  const collab =
    ctx.coHosts.length === 0
      ? 'No'
      : `Yes: ${ctx.coHosts.map((o) => `${o.name} (${o.kind === 'user_group' ? 'user group' : 'company'})`).join(', ')}`;
  let venue: string | undefined;
  if (e.venue?.mode === 'virtual') venue = 'Virtual';
  else if (e.venue?.mode === 'tbc') venue = 'TBC';
  else if (ctx.venue)
    venue = ctx.venue.address ? `${ctx.venue.name}, ${ctx.venue.address}` : undefined;
  return [
    { label: 'Organiser full name', value: ctx.organiser.name },
    { label: 'Organiser email', value: ctx.organiser.email },
    { label: 'City of the event', value: cityOf(ctx) },
    { label: 'Event date', value: day?.day },
    {
      label: "Expected size (dictated by your venue's capacity)",
      value: e.capacity?.value.toString(),
    },
    { label: 'Collaboration with another user group or company', value: collab },
    { label: 'Venue (name and address, or Virtual, or TBC)', value: venue },
  ];
}

/** Where a value came from, for `show`. A value with none says so. */
export function describeSource(s: FieldSource | undefined): string {
  if (!s) return '(NO SOURCE: nothing says where this number came from)';
  switch (s.kind) {
    case 'mail':
      return `(from mail ${s.messageId ?? '?'}: "${s.quote ?? ''}")`;
    case 'paste':
      return `(from pasted text: "${s.quote ?? ''}")`;
    case 'organiser':
      return `(the organiser${s.note ? `: ${s.note}` : ''})`;
    case 'planner_brief':
      return '(the planner brief: expected attendees, an estimate)';
    case 'telegram':
      return `(from your Telegram note ${s.noteId ?? '?'}: "${s.quote ?? ''}")`;
    case 'note':
      return `(from your note ${s.proposalId ?? '?'}${s.surface === 'web' ? ' on the page' : ' on Telegram'}: "${s.quote ?? ''}")`;
  }
}

// ---- show: the whole record ------------------------------------------------------------------------

export function renderShow(ctx: RecordContext): string {
  const e = ctx.event;
  const out: string[] = [];
  const closed = e.closedAt ? `, closed ${utcToLocal(e.closedAt, ctx.timeZone).day}` : '';
  out.push(`${e.title}  (${e._id}, ${e.phase}${closed}, version ${String(e.version)})`);
  out.push('');
  out.push('== MUG New Event Activation Form, in its order ==');
  for (const l of activationForm(ctx)) out.push(`  ${l.label}: ${l.value ?? '(empty)'}`);
  out.push('');
  out.push('== When and where ==');
  if (e.displayTitle) out.push(`  title on the deck: ${e.displayTitle}`);
  const day = localDay(ctx);
  out.push(
    `  ${day ? `${day.day} (${weekdayName(day.day)})` : '(no date)'}, ${e.startTime ?? '?'}-${e.endTime ?? '?'} ${ctx.timeZone}`,
  );
  out.push(
    `  city: ${cityOf(ctx) ?? '(empty)'}${!e.city && ctx.defaultCity ? '  (config EVENT_CITY)' : ''}`,
  );
  out.push(
    `  venue: ${e.venue?.mode ?? '(mode empty)'}; ${ctx.venue ? `${ctx.venue.name} (${ctx.venue._id}), ${ctx.venue.address ?? '(no address on the organisation)'}` : '(no venue organisation)'}`,
  );
  if (e.venue?.contactId)
    out.push(`  venue contact: ${personName(ctx, { contactId: e.venue.contactId })}`);
  out.push(
    `  capacity: ${e.capacity ? `${String(e.capacity.value)}  ${describeSource(e.capacity.source)}` : '(empty)'}`,
  );
  out.push(`  co-hosts: ${ctx.coHosts.map((o) => o.name).join(', ') || '(none)'}`);
  out.push('');
  out.push('== Listing ==');
  const l = e.listing ?? {};
  for (const [k, v] of Object.entries(l)) out.push(`  ${k}: ${indent(String(v))}`);
  if (Object.keys(l).length === 0) out.push('  (empty)');
  out.push('');
  out.push('== Speakers ==');
  for (const t of e.speakers ?? []) {
    const status =
      statusFor(ctx.speakers.get(lc(t.speakerId)), e._id) ?? 'no status for this event';
    const sp = ctx.speakers.get(lc(t.speakerId));
    out.push(`  ${speakerName(ctx, t.speakerId)} (${t.speakerId}, ${status})`);
    out.push(`    LinkedIn (on the speaker): ${sp?.handles.linkedin ?? '(empty)'}`);
    for (const [k, v] of Object.entries(t)) {
      if (k === 'speakerId') continue;
      out.push(`    ${k}: ${typeof v === 'object' ? JSON.stringify(v) : indent(String(v), 6)}`);
    }
  }
  if ((e.speakers ?? []).length === 0) out.push('  (none)');
  out.push('');
  out.push('== Run of show ==');
  (e.runOfShow ?? []).forEach((r, i) => out.push(`  ${String(i + 1)}. ${segmentLine(ctx, r)}`));
  if ((e.runOfShow ?? []).length === 0) out.push('  (empty)');
  out.push('');
  out.push('== Outcome ==');
  out.push(
    e.outcome
      ? `  attendance ${String(e.outcome.attendance)}\n  went well: ${e.outcome.wentWell}\n  went badly: ${e.outcome.wentBadly}`
      : '  (not yet: filled after the event)',
  );
  out.push('');
  out.push('== Photos of the event ==');
  for (const p of e.photos ?? [])
    out.push(`  ${p.path}${p.original ? ` (from ${p.original})` : ''}: ${p.source}`);
  if ((e.photos ?? []).length === 0) out.push('  (none)');
  out.push('');
  out.push('== Expenses (C) ==');
  const ex = e.expenses ?? [];
  const noReceipt = (x: ExpenseLine): string => {
    const note = noReceiptNote(x);
    return note ? `  (${note})` : '';
  };
  for (const x of ex)
    out.push(
      `  ${x.date}  ${x.merchant}  "${x.description}"  ${x.category}  ${centsToText(x.amountCents)} ${x.currency}${x.reimbursable ? '' : '  NOT reimbursable'}${noReceipt(x)}`,
    );
  if (ex.length === 0) out.push('  (none yet: filled after the event, from receipts)');
  else {
    const t = expenseTotals(ex);
    out.push(
      `  computed: reimbursable ${centsToText(t.reimbursableCents)}, non-reimbursable ${centsToText(t.nonReimbursableCents)}`,
    );
  }
  out.push('');
  out.push('== Contact details from your notes ==');
  const details = e.contactDetails ?? [];
  if (details.length === 0) out.push('  (none)');
  for (const d of details)
    out.push(`  ${d.kind} ${d.value}${d.about ? ` (${d.about})` : ''} ${describeSource(d.source)}`);
  out.push('');
  out.push('== Done and published ==');
  const produced = e.produced ?? [];
  if (produced.length === 0) out.push('  (nothing recorded)');
  for (const p of produced)
    out.push(
      `  ${p.output}${p.speakerId ? ` (${speakerName(ctx, p.speakerId)})` : ''}: ${p.on.slice(0, 10)}${p.url ? ` ${p.url}` : ''}`,
      ...(p.imageFrom ? [`    image: ${imageSourceLine(ctx, p.imageFrom)}`] : []),
    );
  if ((e.handovers ?? []).length > 0) out.push('', '== Written or made, and kept ==');
  for (const h of e.handovers ?? [])
    out.push(
      `  ${h.output}${h.speakerId ? ` (${speakerName(ctx, h.speakerId)})` : ''}: ${[h.text, h.image, h.files?.form, h.files?.receipts].filter(Boolean).join(', ')}`,
      ...(h.imageFrom ? [`    image: ${imageSourceLine(ctx, h.imageFrom)}`] : []),
    );
  out.push('');
  out.push('== Identity (M4d) ==');
  out.push(`  aliases: ${(e.aliases ?? []).map((a) => `"${a}"`).join(', ') || '(none)'}`);
  out.push(`  external ids: ${(e.externalIds ?? []).join(', ') || '(none)'}`);
  if (e.notes) out.push('', '== Notes ==', indent(e.notes, 2, true));
  return out.join('\n');
}

const indent = (s: string, n = 4, first = false): string =>
  (first ? ' '.repeat(n) : '') + s.replace(/\n/g, `\n${' '.repeat(n)}`);

/** `unconfirmed`: for a reader that must not name them in a post, and has only this line to go by. */
export function segmentLine(
  ctx: RecordContext,
  r: RunOfShowItem,
  unconfirmed: 'as anyone' | 'marked' | 'unnamed' = 'as anyone',
): string {
  const named = (id: string | undefined, name: string): string =>
    unconfirmed === 'as anyone' ||
    id === undefined ||
    isDeclined(ctx, id) ||
    isConfirmedStatus(statusFor(ctx.speakers.get(lc(id)), ctx.event._id))
      ? name
      : unconfirmed === 'marked'
        ? `${name} (NOT CONFIRMED)`
        : '(a speaker who is NOT CONFIRMED)';
  const what =
    r.kind === 'speaker'
      ? `speaker: ${
          segmentSpeakers(r)
            .map(
              (id) =>
                `${named(id, speakerName(ctx, id))}${isDeclined(ctx, id) ? (isSkipped(r, (x) => isDeclined(ctx, x)) ? ' (declined: skipped)' : ' (declined)') : ''}`,
            )
            .join(', ') || '(no speaker)'
        }`
      : r.kind === 'host_talk'
        ? `host talk${r.presenter ? `: ${named(r.presenter.speakerId, personName(ctx, r.presenter))}` : ''}`
        : r.kind.replace('_', ' ');
  return `${what} — run by ${r.runBy ? personName(ctx, r.runBy) : '(nobody yet)'}${isFreeText(r.runBy) ? ' (not a contact)' : ''}${r.notes ? ` (${r.notes})` : ''}`;
}

// ---- brief: the document the organiser used to keep ------------------------------------------------

const KIND_LABEL: Record<RunOfShowItem['kind'], string> = {
  opening: 'Opening',
  host_talk: "The host's presentation",
  speaker: 'Talk',
  quiz_announce: 'Quiz announcement',
  quiz: 'Quiz',
  closing: 'Closing',
};

/**
 * §1a: the record rendered as the organiser's own event document: the listing, the speaker blocks, the event details
 * and the run of show. Only what the record holds: an empty field is left out, never filled with a placeholder that
 * could be mistaken for content. `missing` says what is empty.
 */
export function renderBrief(ctx: RecordContext): string {
  const e = ctx.event;
  const l = e.listing ?? {};
  const out: string[] = [];
  const day = localDay(ctx);
  const talks = (e.speakers ?? []).filter((t) => isConfirmed(ctx, t));

  out.push(`# ${e.title}`, '');
  if (l.headline) out.push(l.headline, '');
  if (l.description) out.push(l.description, '');
  if (talks.length > 0) {
    out.push('Confirmed speakers:', '');
    for (const t of talks) {
      out.push(`- ${speakerName(ctx, t.speakerId)}${t.affiliation ? ` – ${t.affiliation}` : ''}`);
      if (t.title) out.push(`  ${t.title}`);
    }
    out.push('');
  }
  out.push('Event details:', '');
  if (day) out.push(`- Date: ${formatLongDate(day.day)}`);
  if (e.startTime || e.endTime) out.push(`- Time: ${e.startTime ?? '?'}–${e.endTime ?? '?'}`);
  if (e.venue?.mode === 'virtual') out.push('- Location: online');
  else if (ctx.venue)
    out.push(`- Location: ${ctx.venue.name}${ctx.venue.address ? `, ${ctx.venue.address}` : ''}`);
  out.push('');
  if (l.foodProvided === true) out.push('Food & drinks provided', '');
  if (l.registrationNotice) out.push(l.registrationNotice, '');
  else if (l.registrationRestricted === true)
    out.push('Only registered people will be allowed to enter.', '');
  if (l.outro) out.push(l.outro, '');
  const register = registrationLink(e);
  if (register) out.push(`Register: ${register}`);
  if (l.communityPageUrl) out.push(`LinkedIn: ${l.communityPageUrl}`);
  if (l.speakerFormUrl) out.push(`Want to speak? ${l.speakerFormUrl}`);
  if (register || l.communityPageUrl || l.speakerFormUrl) out.push('');

  for (const t of talks) {
    const sp = ctx.speakers.get(lc(t.speakerId));
    out.push('---', '', `Speaker: ${speakerName(ctx, t.speakerId)}`);
    if (t.language) out.push(`Language: ${t.language}`);
    if (t.title) out.push(`Title: ${t.title}`);
    if (t.abstract) out.push('', 'Abstract:', t.abstract);
    if (t.aboutTheAuthor) out.push('', 'About the author:', t.aboutTheAuthor);
    out.push('');
    if (sp?.handles.linkedin) out.push(`LinkedIn: ${sp.handles.linkedin}`);
    if (t.durationMinutes !== undefined) out.push(`Duration: ${String(t.durationMinutes)} minutes`);
    out.push('');
  }

  // M8: a declined speaker's segment stays in the record, and is left out of what is made from it.
  const ros = (e.runOfShow ?? []).filter((r) => !isSkipped(r, (id) => isDeclined(ctx, id)));
  if (ros.length > 0) {
    out.push('---', '', 'Run of show:', '');
    ros.forEach((r, i) => {
      const who =
        r.kind === 'speaker' && r.speakerId
          ? `: ${givers(ctx, r)}`
          : r.kind === 'host_talk' && r.presenter
            ? `: ${personName(ctx, r.presenter)}`
            : '';
      out.push(
        `${String(i + 1)}. ${KIND_LABEL[r.kind]}${who}${r.runBy ? ` — ${personName(ctx, r.runBy)}` : ''}`,
      );
    });
    out.push('');
  }
  return `${out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()}\n`;
}

/** Who gives a talk, those who declined left out, and its title: said once when it is the same for all. */
function givers(ctx: RecordContext, r: RunOfShowItem): string {
  const ids = segmentSpeakers(r).filter((id) => !isDeclined(ctx, id));
  const titles = new Set(ids.map((id) => talkTitle(ctx.event, id)).filter((t) => t !== ''));
  return titles.size === 1
    ? `${ids.map((id) => speakerName(ctx, id)).join(' and ')}${[...titles][0] ?? ''}`
    : ids.map((id) => `${speakerName(ctx, id)}${talkTitle(ctx.event, id)}`).join(' and ');
}

function talkTitle(e: Event, speakerId: string): string {
  const t = e.speakers?.find((x) => lc(x.speakerId) === lc(speakerId))?.title;
  return t ? ` ("${t}")` : '';
}

function formatLongDate(day: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  return d.toLocaleDateString('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}
