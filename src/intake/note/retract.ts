import { SPEAKER_TRANSITIONS } from '../../agents/speakers/transitions.js';
import { foldForName, organisationNamed } from '../../domain/event-identity.js';
import type { Event, ProducedOutput } from '../../domain/event.schema.js';
import type { Organisation } from '../../domain/organisation.schema.js';
import type { Speaker, SpeakerStatus } from '../../domain/speaker.schema.js';
import type { ProposedField, Question } from '../../domain/telegram.schema.js';
import { dayMonth } from '../../events/readiness.js';
import { describeSource } from '../../events/record-view.js';
import type { NoLonger, RetractableField } from '../../events/speaker-intake.js';
import { utcToLocal } from '../../events/local-time.js';
import { mentions } from './event-match.js';
import { retractionCue } from './guards.js';
import { segmentSpeakers } from '../../events/talk-order.js';

/**
 * M8: a note can say something is no longer so. Pure.
 *
 * The model reports WHAT is retracted (`no_longer`: a field, the name, the words that say so). Code decides the rest:
 *  - the words must hold a cue from a closed list (`retractionCue`), or nothing is taken;
 *  - a retraction names something on THIS event (a co-host, the venue, a speaker), matched by name or alias, or a
 *    first name only one speaker has; it never creates an organisation or a speaker;
 *  - every line of the event's notes that names it is offered whole, on its own tick, never edited;
 *  - what goes with it and what follows from it is shown before Write (`consequences`); nothing is written until then.
 *
 * Nothing is deleted: a co-host leaves the list (the organisation stays), a venue's link goes (the organisation stays),
 * a speaker is declined for the event through the pipeline's own table (their talk, documents and files stay).
 */

/** What a retraction of each kind replaces among the plain fields, when the model also put its name there. */
const PLAIN_KEY: Record<RetractableField, ProposedField['key']> = {
  co_host: 'coHost',
  venue_name: 'venue',
  speaker_name: 'speaker',
};

interface RetractContext {
  /** The event the note is for; a new event holds nothing to retract. */
  event?: Event;
  venue: Organisation | null;
  organisations: readonly Organisation[];
  speakers: readonly Speaker[];
  timeZone: string;
  /** Approval requests waiting with a draft to a speaker for this event, by speaker id (lower case). */
  waitingDrafts?: ReadonlyMap<string, readonly string[]>;
}

interface Retracted {
  fields: ProposedField[];
  notes: string[];
  questions?: Question[];
}

const lc = (s: string): string => s.toLowerCase();
const fold = (s: string): string => foldForName(s);

/** "the listing" for the warning that something already produced may still name what goes. */
const PRODUCED_WORDS: Partial<Record<ProducedOutput, string>> = {
  activation_form: 'The activation form',
  listing: 'The listing',
  announcement: 'The announcement post',
  event_deck: 'The event deck',
  mc_script: 'The MC script',
  speaker_post: 'Their speaker post',
  thank_you_post: 'The thank-you post',
};

function producedWarnings(
  e: Event,
  outputs: ProducedOutput[],
  tz: string,
  speakerId?: string,
): string[] {
  return (e.produced ?? [])
    .filter(
      (p) =>
        outputs.includes(p.output) &&
        (p.output !== 'speaker_post' ||
          (speakerId !== undefined &&
            p.speakerId !== undefined &&
            lc(p.speakerId) === lc(speakerId))),
    )
    .map(
      (p) =>
        `! ${PRODUCED_WORDS[p.output] ?? p.output} was marked produced on ${dayMonth(utcToLocal(p.on, tz).day)}: it may still name them. Update it yourself.`,
    );
}

/** The consumers still waiting (not recorded as produced) among `names`, in words: "Activation form and Listing". */
function stillWaiting(e: Event, which: [ProducedOutput, string][]): string[] {
  return which.filter(([o]) => !(e.produced ?? []).some((p) => p.output === o)).map(([, n]) => n);
}
const and = (xs: string[]): string =>
  xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1) ?? ''}`;

/**
 * The event's notes lines naming any of `names`, each offered for removal whole. A line that also says something else
 * (a clause that does not name it) is shown whole, flagged: the organiser decides; the bot never rewords their words.
 */
function notesLines(
  e: Event,
  names: readonly string[],
  item: NoLonger,
  taken: readonly ProposedField[],
): ProposedField[] {
  const out: ProposedField[] = [];
  for (const line of e.notes?.split('\n') ?? []) {
    if (line.trim() === '' || !names.some((n) => mentions(line, n))) continue;
    if (taken.some((f) => f.key === 'notesLineRemoved' && f.value === line)) continue;
    const clauses = line.split(/[.;,]|\band\b|\bbut\b/i).filter((c) => /[\p{L}\p{N}]/u.test(c));
    const alsoOther = clauses.some((c) => !names.some((n) => mentions(c, n)));
    out.push({
      key: 'notesLineRemoved',
      span: item.words,
      value: line,
      retracts: item.name,
      display: `remove from the event's notes: "${line.trim()}" (no longer so)`,
      ...(alsoOther ? { consequences: ['this line also says other things'] } : {}),
      confirmed: false,
    });
  }
  return out;
}

/** The speakers of this event: a talk on it, or a status for it. */
function eventSpeakers(e: Event, speakers: readonly Speaker[]): Speaker[] {
  return speakers.filter(
    (s) =>
      (e.speakers ?? []).some((t) => lc(t.speakerId) === lc(s._id)) ||
      s.perEvent.some((p) => lc(p.eventId) === lc(e._id)),
  );
}

/** Full name, or a first name only one of them has; several with that first name are all returned (and asked). */
function speakersNamed(on: readonly Speaker[], written: string): Speaker[] {
  const k = fold(written);
  if (k === '') return [];
  const full = on.filter(
    (s) => fold(s.name) === k || (s.preferredName && fold(s.preferredName) === k),
  );
  if (full.length > 0) return full;
  return on.filter((s) => fold(s.name).split(' ')[0] === k);
}

const CONFIRMED_LIKE: readonly SpeakerStatus[] = [
  'confirmed',
  'abstract_received',
  'slides_received',
  'thanked',
];

/** "Basil hasn't confirmed after all": un-confirming, which the table has no way to say. */
const UNCONFIRM = /\bconfirm/i;
const DROP =
  /\b(?:dropped out|pulled out|withdr[ea]wn?|cancell?ed|can['’]?t make it|cannot make it|won['’]t|out of|not (?:speaking|coming|presenting|giving))\b/i;

/**
 * The retractions a note's `no_longer` list names on this event. `taken` are the fields already proposed (a notes line
 * offered twice is offered once).
 */
export function retract(
  note: string,
  items: readonly NoLonger[],
  c: RetractContext,
  taken: readonly ProposedField[] = [],
  /** The organiser answered No longer to a held value: their answer is the cue. */
  opts: { answered?: boolean } = {},
): Retracted {
  const fields: ProposedField[] = [];
  const notes: string[] = [];
  const questions: Question[] = [];
  const e = c.event;
  for (const item of items) {
    // "Basil hasn't confirmed after all": un-confirming, which the table cannot say; said whatever the cue.
    if (item.field === 'speaker_name' && UNCONFIRM.test(item.words) && !DROP.test(item.words)) {
      notes.push(
        `"${item.words}": a confirmation is not taken back by a note. The pipeline's only way on from confirmed is declined: if ${item.name} is not speaking, say they dropped out.`,
      );
      continue;
    }
    if (!opts.answered && !retractionCue(item.words)) {
      notes.push(`"${item.words}" does not say it is no longer so: not taken.`);
      continue;
    }
    if (!e) {
      notes.push(`"${item.name}": a new event holds nothing to remove.`);
      continue;
    }
    const all = [...taken, ...fields];
    const nothing = (what: string): void => {
      notes.push(`Nothing on the record says ${item.name} ${what} ${e.title}: nothing to remove.`);
    };
    if (item.field === 'co_host') {
      const hosts = c.organisations.filter((o) => e.coHostOrganisationIds.includes(o._id));
      const org = organisationNamed(hosts, item.name);
      const names = [item.name, ...(org ? [org.name, ...(org.aliases ?? [])] : [])];
      const lines = notesLines(e, names, item, all);
      if (!org && lines.length === 0) {
        nothing('is co-hosting');
        continue;
      }
      if (org) {
        const left = hosts.filter((o) => o._id !== org._id);
        fields.push({
          key: 'coHostRemoved',
          span: item.words,
          retracts: item.name,
          value: org.name,
          refId: org._id,
          display: `✕ co-host: ${org.name}, no longer`,
          listOthers: hosts.map((o) => o.name),
          listOtherIds: hosts.map((o) => o._id),
          consequences: [
            'The organisation stays in the directory.',
            ...(left.length === 0
              ? ["After this: no co-hosts; the activation form's collaboration answer becomes No."]
              : []),
            ...producedWarnings(
              e,
              ['activation_form', 'listing', 'announcement', 'thank_you_post'],
              c.timeZone,
            ),
          ],
          confirmed: false,
        });
      }
      fields.push(...lines);
      continue;
    }
    if (item.field === 'venue_name') {
      const venue = c.venue && organisationNamed([c.venue], item.name) ? c.venue : null;
      const names = [item.name, ...(venue ? [venue.name, ...(venue.aliases ?? [])] : [])];
      const lines = notesLines(e, names, item, all);
      if (!venue && lines.length === 0) {
        nothing('is the venue of');
        continue;
      }
      if (venue) {
        const goes: string[] = [];
        if (e.venue?.contactId)
          goes.push("goes with it: the venue's contact person (that venue's person)");
        if (e.venue?.arrivalTime)
          goes.push(
            `goes with it: the arrival time ${e.venue.arrivalTime} (that venue's setup time)`,
          );
        const blocked = stillWaiting(e, [
          ['activation_form', 'Activation form'],
          ['listing', 'Listing'],
          ['announcement', 'Announcement post'],
        ]);
        fields.push({
          key: 'venueRemoved',
          span: item.words,
          retracts: item.name,
          value: venue.name,
          refId: venue._id,
          display: `✕ venue: ${venue.name}, no longer`,
          consequences: [
            ...goes,
            e.venue?.mode === 'virtual'
              ? 'The event stays online (virtual).'
              : 'The venue becomes TBC.',
            'The organisation stays in the directory.',
            ...(e.venue?.mode !== 'virtual' && blocked.length > 0
              ? [
                  `After this: ${and(blocked)} ${blocked.length === 1 ? 'is' : 'are'} blocked on a venue.`,
                ]
              : []),
            ...producedWarnings(
              e,
              ['activation_form', 'listing', 'announcement', 'thank_you_post'],
              c.timeZone,
            ),
          ],
          confirmed: false,
        });
        if (e.capacity)
          fields.push({
            key: 'capacityRemoved',
            span: item.words,
            retracts: item.name,
            value: String(e.capacity.value),
            display: `✕ capacity: ${String(e.capacity.value)} (offered: a capacity from ${venue.name} is wrong for the next venue)`,
            consequences: [`it came ${describeSource(e.capacity.source).replace(/^\(|\)$/g, '')}`],
            confirmed: false,
          });
      }
      fields.push(...lines);
      continue;
    }
    // ---- a speaker ----
    const on = eventSpeakers(e, c.speakers);
    const named = speakersNamed(on, item.name);
    const lines = notesLines(e, [item.name, ...named.map((s) => s.name)], item, all);
    if (named.length === 0) {
      if (lines.length === 0) nothing('is speaking at');
      fields.push(...lines);
      continue;
    }
    const proposable = named.filter((s) => {
      const status = s.perEvent.find((p) => lc(p.eventId) === lc(e._id))?.status;
      if (status === 'declined') {
        notes.push(`${s.name} is already declined for this event: nothing to change.`);
        return false;
      }
      if (status !== undefined && !SPEAKER_TRANSITIONS[status].includes('declined')) {
        notes.push(
          `${s.name} is at "${status}" for this event, and the pipeline has no way to declined from there: nothing written.`,
        );
        return false;
      }
      return true;
    });
    if (proposable.length === 0) continue;
    const i = taken.length + fields.length;
    // Several with that first name: each is its own item, and which one is asked; only the one chosen stays.
    for (const sp of proposable) fields.push(declineField(e, sp, item, on, c));
    if (proposable.length > 1)
      questions.push({
        kind: 'which',
        field: i,
        prompt: `"${item.name}" is the first name of more than one speaker on this event. Which one does "${item.words}" mean?`,
        options: [
          ...proposable.map((sp) => ({ label: sp.name, value: sp._id })),
          { label: 'Neither', value: 'none' },
        ],
      });
    fields.push(...lines);
  }
  return { fields, notes, ...(questions.length > 0 ? { questions } : {}) };
}

/** The decline of one speaker, with what follows from it. Their talk, documents and files stay. */
function declineField(
  e: Event,
  s: Speaker,
  item: NoLonger,
  on: readonly Speaker[],
  c: Pick<RetractContext, 'timeZone' | 'waitingDrafts'>,
): ProposedField {
  const status = s.perEvent.find((p) => lc(p.eventId) === lc(e._id))?.status;
  const confirmedOthers = (e.speakers ?? []).filter((t) => {
    if (lc(t.speakerId) === lc(s._id)) return false;
    const st = on
      .find((x) => lc(x._id) === lc(t.speakerId))
      ?.perEvent.find((p) => lc(p.eventId) === lc(e._id))?.status;
    return st !== undefined && CONFIRMED_LIKE.includes(st);
  });
  const segment = (e.runOfShow ?? []).some((r) =>
    segmentSpeakers(r).some((id) => lc(id) === lc(s._id)),
  );
  const shared = (e.runOfShow ?? []).some(
    (r) => segmentSpeakers(r).length > 1 && segmentSpeakers(r).some((id) => lc(id) === lc(s._id)),
  );
  const talk = (e.speakers ?? []).some((t) => lc(t.speakerId) === lc(s._id));
  const drafts = c.waitingDrafts?.get(lc(s._id)) ?? [];
  return {
    key: 'speakerDeclined',
    span: item.words,
    retracts: item.name,
    value: s.name,
    refId: s._id,
    display: `✕ speaker: ${s.name}, declined for this event`,
    ...(status ? { replaces: status } : {}),
    consequences: [
      ...(talk ? ['Their talk stays on the record, with their documents, photo and deck.'] : []),
      'They leave the brief, the listing, the speaker posts, the run of show, the MC script and the deck; readiness no longer asks for their post, abstract or photo.',
      ...(segment
        ? [
            shared
              ? 'Their talk stays in the run of show with its other speakers.'
              : 'Their segment in the run of show stays, marked declined, and is skipped.',
          ]
        : []),
      ...(status !== undefined && CONFIRMED_LIKE.includes(status) && confirmedOthers.length === 0
        ? [
            'After this: no confirmed speaker; the Activation form, Listing, Announcement post, Speaker posts and Event deck are blocked on one.',
          ]
        : []),
      ...drafts.map(
        (id) =>
          `A draft to ${s.name} waits for approval: reject it with npm run approvals -- reject ${id} --reason "…"`,
      ),
      ...producedWarnings(
        e,
        ['speaker_post', 'announcement', 'listing', 'event_deck', 'mc_script', 'thank_you_post'],
        c.timeZone,
        s._id,
      ),
    ],
    confirmed: false,
  };
}

/**
 * A Replaces on the co-hosts: each one that goes is its own line, shown before Write, never the hidden consequence of
 * a button. `confirmed` as the organiser answered (Replaces confirms them all; each can be unticked).
 */
export function coHostsReplaced(f: ProposedField, confirmed: boolean): ProposedField[] {
  const ids = f.listOtherIds;
  if (f.key !== 'coHost' || !ids) return [];
  return ids.map((id, i) => ({
    key: 'coHostRemoved' as const,
    span: f.span,
    value: f.listOthers?.[i] ?? id,
    refId: id,
    display: `✕ co-host: ${f.listOthers?.[i] ?? id}, removed (replaced by ${f.value})`,
    listOthers: [...(f.listOthers ?? [])],
    listOtherIds: [...ids],
    consequences: ['The organisation stays in the directory.'],
    confirmed,
  }));
}

/**
 * "After this: co-hosts are ...": what the list is once the ticked removals and additions are written. Undefined when
 * the proposal takes no co-host off.
 */
export function coHostsAfter(fields: readonly ProposedField[]): string | undefined {
  const live = fields.filter((f) => !f.dropped);
  const removals = live.filter((f) => f.key === 'coHostRemoved');
  const first = removals[0];
  if (!first) return undefined;
  const ids = first.listOtherIds ?? [];
  const names = first.listOthers ?? [];
  const gone = new Set(removals.filter((f) => f.confirmed && !f.heldFor).map((f) => f.refId));
  const kept = ids.flatMap((id, i) => (gone.has(id) ? [] : [names[i] ?? id]));
  const added = live
    .filter((f) => f.key === 'coHost' && f.confirmed && !f.heldFor)
    .map((f) => f.value)
    .filter((n) => !kept.includes(n));
  const after = [...kept, ...added];
  return after.length === 0
    ? "After this: no co-hosts (the activation form's collaboration answer becomes No)."
    : `After this: co-hosts are ${after.join(', ')}.`;
}

/** Two spans naming the same thing: equal, or one inside the other ("Basil" in "Basil Holloway"), case folded. */
export function sameName(x: string, y: string): boolean {
  const a = fold(x);
  const b = fold(y);
  return a !== '' && b !== '' && (a === b || a.includes(b) || b.includes(a));
}

/** Whether a plain field is the same thing a retraction names (the model put the name in both places). */
export function namesTheSame(f: ProposedField, item: NoLonger): boolean {
  return f.key === PLAIN_KEY[item.field] && sameName(f.span, item.name);
}

/** A held single value answered No longer: why a note does not remove it, and what does. */
export function notRetractable(f: ProposedField, eventId: string | undefined): string {
  const id = eventId ?? '<id>';
  const clear = (path: string): string =>
    `"${f.span}": not removed by a note. To clear it: npm run event -- set ${id} --field ${path} --clear`;
  switch (f.key) {
    case 'capacity':
      return clear('capacity');
    case 'city':
      return clear('city');
    case 'startTime':
      return clear('startTime');
    case 'endTime':
      return clear('endTime');
    case 'foodProvided':
      return clear('listing.foodProvided');
    case 'online':
      return clear('venue.mode');
    case 'talkDuration':
      return clear(`speakers.${f.refId ?? '<speakerId>'}.durationMinutes`);
    case 'talkLanguage':
      return clear(`speakers.${f.refId ?? '<speakerId>'}.language`);
    case 'talkTitle':
      return clear(`speakers.${f.refId ?? '<speakerId>'}.title`);
    case 'speakerAffiliation':
      return clear(`speakers.${f.refId ?? '<speakerId>'}.affiliation`);
    case 'date':
      return `"${f.span}": the date is not removed by a note. An event with no date is rarely what is meant, and the date is how notes and mail find the event: send the new date instead.`;
    case 'speakerConfirmed':
      return `"${f.span}": a confirmation is not taken back by a note. The pipeline's only way on from confirmed is declined: if they are not speaking, say they dropped out.`;
    default:
      return `"${f.span}": no longer so. A note does not remove this: the record still says what it said.`;
  }
}

/** The retraction a held value's No longer means, for the kinds a note can retract. */
export function heldAsRetraction(f: ProposedField, words: string): NoLonger | undefined {
  const field: RetractableField | undefined =
    f.key === 'coHost'
      ? 'co_host'
      : f.key === 'venue'
        ? 'venue_name'
        : f.key === 'speaker'
          ? 'speaker_name'
          : undefined;
  return field ? { field, name: f.span, words } : undefined;
}
