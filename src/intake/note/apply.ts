import { resolve } from 'node:path';
import { assertTransition, IllegalTransitionError } from '../../agents/speakers/transitions.js';
import type {
  ContactDetail,
  Event,
  EventPatch,
  EventSpeaker,
  FieldSource,
  SpeakerPhoto,
} from '../../domain/event.schema.js';
import type { Organisation } from '../../domain/organisation.schema.js';
import type { NotePayload, Surface } from '../../domain/proposal.schema.js';
import type { ProposedField } from '../../domain/telegram.schema.js';
import { declareWrite, type WriteDeclaration, type WriteSource } from '../../record/provenance.js';
import type { EventAdmin } from '../../events/event-admin.js';
import { localToUtcIso, utcToLocal } from '../../events/local-time.js';
import { storePhoto } from '../../events/material.js';
import { createSpeakerFromName } from '../../events/new-speaker.js';
import { withUnset } from '../../repositories/base.repository.js';
import type { OrganisationsRepository } from '../../repositories/organisations.repository.js';
import type { SpeakersRepository } from '../../repositories/speakers.repository.js';
import { foldName } from '../../events/import-document.js';
import { assignTalk, numberedTalks, segmentSpeakers } from '../../events/talk-order.js';
import { isConfirmedStatus, statusFor } from '../../events/record-view.js';
import { stillUnconfirmed } from './talk-speakers.js';
import type { Speaker } from '../../domain/speaker.schema.js';
import { coHostPath } from '../../record/provenance.js';

/** Where a photo sent to the bot is from, as the record keeps it. The program's words: test/support/real-content.ts goes by this. */
export const photoSource = (day: string): string => `sent by the organiser to the bot, ${day}`;

/**
 * M6: writes the CONFIRMED fields of one note, and nothing else, through the same validated paths as the event CLI
 * (EventAdmin, the repositories). A proposal made against one version of the event is never written over a later one:
 * the organiser sends the note again and sees what the record holds now.
 */

export class StaleProposalError extends Error {
  constructor() {
    super('The record changed since this was proposed: send the note again.');
    this.name = 'StaleProposalError';
  }
}

interface ApplyDeps {
  admin: EventAdmin;
  organisations: Pick<OrganisationsRepository, 'insert' | 'findById' | 'updateWithRetry'>;
  speakers: SpeakersRepository;
  timeZone: string;
  now: () => Date;
  /** The repository root, for a photo's file (default: cwd). */
  root?: string;
}

/**
 * A write that failed part-way. The database is a standalone server (no replica set), so there is no transaction: what
 * was already written stays. This names every write that happened before the failure, with ids, so nothing is left
 * behind unseen; organisations and speakers no event refers to are also listed by `npm run events -- unreferenced`.
 */
export class PartialWriteError extends Error {
  constructor(
    public override readonly cause: unknown,
    /** Each write that happened, in order: "created organisation NORVELA (6b...)". */
    public readonly done: readonly string[],
  ) {
    super(
      `Stopped part-way: ${cause instanceof Error ? cause.message : 'an error'}. Already written and left as it is: ${done.join('; ')}.`,
    );
    this.name = 'PartialWriteError';
  }
}

export interface Applied {
  event: Event;
  written: string[];
  skipped: string[];
  /** What is still to do after this write, for the same reply. */
  remarks: string[];
}

/** What a note's Write needs: the proposal's id, its event and version, the note, and where it was written. */
export interface NoteToApply {
  _id: string;
  eventId?: string | undefined;
  baseVersion?: number | undefined;
  surface: Surface;
  payload: NotePayload;
}

/** Facts about the one speaker a note is about. */
const ABOUT_SPEAKER: ReadonlySet<ProposedField['key']> = new Set([
  'speakerConfirmed',
  'talkDuration',
  'talkLanguage',
  'talkTitle',
  'speakerAffiliation',
  'speakerPhoto',
]);

const talkPath = (speakerId: string): string => `speakers.${speakerId.toLowerCase()}`;

/** The record paths one confirmed field writes, for the ledger. */
function pathsOf(
  f: ProposedField,
  talkId: string | undefined,
  speakerId: string | undefined,
  coHostId?: string,
): string[] {
  const talk = (x: string | undefined) => (x ? talkPath(x) : undefined);
  switch (f.key) {
    case 'date':
      return ['date'];
    case 'startTime':
      return ['startTime', 'date'];
    case 'endTime':
      return ['endTime'];
    case 'city':
      return ['city'];
    case 'venue':
      return ['venueOrganisationId', 'venue.mode'];
    case 'online':
      return ['venue.mode'];
    case 'capacity':
      return ['capacity'];
    case 'coHost':
      return [coHostId ? coHostPath(coHostId) : 'coHostOrganisationIds'];
    case 'foodProvided':
      return ['listing.foodProvided'];
    case 'speaker':
      return [talk(speakerId)].filter((x): x is string => x !== undefined);
    case 'talkDuration':
      return [talk(talkId)]
        .filter((x): x is string => x !== undefined)
        .map((t) => `${t}.durationMinutes`);
    case 'talkLanguage':
      return [talk(talkId)].filter((x): x is string => x !== undefined).map((t) => `${t}.language`);
    case 'talkTitle':
      return [talk(talkId)].filter((x): x is string => x !== undefined).map((t) => `${t}.title`);
    case 'speakerAffiliation':
      return [talk(talkId)]
        .filter((x): x is string => x !== undefined)
        .map((t) => `${t}.affiliation`);
    case 'talkSpeaker':
      return ['runOfShow'];
    case 'speakerPhoto':
      return [talk(talkId)].filter((x): x is string => x !== undefined).map((t) => `${t}.photo`);
    case 'notesLineRemoved':
      return ['notes'];
    // M8: a retraction's paths; each removed leaf goes into the ledger with its `before` and no `after`.
    case 'coHostRemoved':
      return [f.refId ? coHostPath(f.refId) : 'coHostOrganisationIds'];
    case 'venueRemoved':
      return ['venueOrganisationId', 'venue'];
    case 'capacityRemoved':
      return ['capacity'];
    default:
      return [];
  }
}

/**
 * M9: what a Write applies, whichever producer proposed it. A note's fields declare the note and each field's span; a
 * mail proposal's declare the message and the sentence that stated each value. The writer is the same.
 */
export interface FieldsToApply {
  proposalId: string;
  eventId?: string | undefined;
  /** The event's version the proposal was made against: checked when `checkBase` (a note). */
  baseVersion?: number | undefined;
  checkBase: boolean;
  via: 'note' | 'mail';
  surface: Surface;
  fields: readonly ProposedField[];
  newEventTitle?: string | undefined;
  /** The source of anything not covered by a field (the note as a whole). */
  whole: WriteSource;
  /** The source each field's paths are declared with, in the ledger. */
  sourceOf: (f: ProposedField) => WriteSource;
  /** The source stored on the value itself, where the record keeps one (capacity, contact details). */
  fieldSourceOf: (f: ProposedField) => FieldSource;
}

export async function applyNote(note: NoteToApply, deps: ApplyDeps): Promise<Applied> {
  // Every write of a note is the note's: each path its field's own span, anything else the note as a whole.
  return await applyFields(
    {
      proposalId: note._id,
      eventId: note.eventId,
      baseVersion: note.baseVersion,
      checkBase: true,
      via: 'note',
      surface: note.surface,
      fields: note.payload.fields,
      newEventTitle: note.payload.newEventTitle,
      whole: whole(note),
      sourceOf: (f) => ({
        kind: 'note',
        proposalId: note._id,
        quote: f.span,
        surface: note.surface,
      }),
      fieldSourceOf: (f) => ({
        kind: 'note',
        proposalId: note._id,
        quote: f.span,
        surface: note.surface,
      }),
    },
    deps,
  );
}

export async function applyFields(input: FieldsToApply, deps: ApplyDeps): Promise<Applied> {
  const done: string[] = [];
  try {
    return await declareWrite(
      { via: input.via, proposalId: input.proposalId, source: input.whole },
      () => applyWrites(input, deps, done),
    );
  } catch (err) {
    if (done.length === 0) throw err;
    throw new PartialWriteError(err, done);
  }
}

async function applyWrites(note: FieldsToApply, deps: ApplyDeps, done: string[]): Promise<Applied> {
  const spanSource = note.sourceOf;
  const via = note.via;
  const asField = <T>(f: ProposedField | undefined, fn: () => Promise<T>): Promise<T> =>
    f ? declareWrite({ via, proposalId: note.proposalId, source: spanSource(f) }, fn) : fn();
  // A held value (its clause says "not", "only"...) is never written, whatever its tick says: only Added frees it.
  const chosen = note.fields.filter((f) => f.confirmed && !f.dropped && !f.heldFor);
  const of = (k: ProposedField['key']): ProposedField | undefined =>
    chosen.find((f) => f.key === k);
  const written: string[] = [];
  const skipped: string[] = [];

  // ---- the event: new (with the title the organiser typed) or the one proposed against, unchanged since ----
  let event: Event;
  if (note.eventId) {
    event = await deps.admin.find(note.eventId);
    if (note.checkBase && event.version !== note.baseVersion) throw new StaleProposalError();
  } else {
    const title = note.newEventTitle;
    if (!title) throw new Error('applyNote: neither an event nor a new title');
    // The title is not from the note: it is published, so the organiser typed it as a reply.
    const typedTitle: WriteSource = {
      kind: 'typed',
      command: `New event "${title}", title typed on ${note.surface === 'web' ? 'the page' : 'Telegram'}`,
    };
    event = await declareWrite({ via, proposalId: note.proposalId, source: typedTitle }, () =>
      deps.admin.create({
        title,
        phase: 'idea',
        coHostOrganisationIds: [],
        agenda: [],
      }),
    );
    written.push(`new event "${event.title}"`);
    done.push(`created event "${event.title}" (${event._id})`);
  }
  const base = event.version;

  // ---- the venue organisation: an existing one, or a new one, then its address and contact ----
  let venue: Organisation | null = event.venueOrganisationId
    ? await deps.organisations.findById(event.venueOrganisationId)
    : null;
  /** A stored organisation, or a new one of the kind the organiser chose; never one with no kind. */
  const resolveOrg = async (f: ProposedField): Promise<Organisation | null> => {
    if (f.refId) return await deps.organisations.findById(f.refId);
    if (f.unknownOrg && !f.orgKind) {
      skipped.push(`${f.value}: not created, no kind was chosen`);
      return null;
    }
    const created = await asField(f, () =>
      deps.organisations.insert({
        name: f.value,
        kind: f.orgKind ?? 'venue',
        contacts: [],
        history: [],
      }),
    );
    done.push(`created organisation ${created.name} (${created._id}), ${created.kind}`);
    return created;
  };
  const venueField = of('venue');
  if (venueField) {
    venue = await resolveOrg(venueField);
    if (venue) written.push(`venue ${venue.name}${venueField.refId ? '' : ' (new organisation)'}`);
  }
  const coHostField = of('coHost');
  const coHostOrg = coHostField ? await resolveOrg(coHostField) : null;
  const address = of('venueAddress');
  const contact = of('venueContactName');
  if ((address || contact) && !venue) skipped.push('venue address and contact: there is no venue');
  else if (venue && (address || contact)) {
    const id = venue._id;
    const orgDecl: WriteDeclaration = {
      via,
      proposalId: note.proposalId,
      byPath: {
        ...(address ? { address: spanSource(address) } : {}),
        ...(contact ? { contacts: spanSource(contact) } : {}),
      },
    };
    venue =
      (await declareWrite(orgDecl, () =>
        deps.organisations.updateWithRetry(id, (o) => ({
          ...(address ? { address: address.value } : {}),
          ...(contact && !o.contacts.some((p) => p.name === contact.value)
            ? { contacts: [...o.contacts, { name: contact.value, role: 'venue contact' }] }
            : {}),
        })),
      )) ?? venue;
    done.push(
      `updated organisation ${venue.name} (${venue._id}): ${[address ? 'address' : '', contact ? 'contact' : ''].filter(Boolean).join(' and ')}`,
    );
    if (address) written.push(`address of ${venue.name}`);
    if (contact) written.push(`${contact.value} as a contact at ${venue.name}`);
  }

  // ---- the speaker: an existing one or a new one (no address), on the event's talks ----
  const speakerField = of('speaker');
  let speakerId = speakerField?.refId;
  if (speakerField && !speakerId) {
    speakerId = (await createSpeakerFromName(deps.speakers, speakerField.value))._id;
    done.push(`created speaker ${speakerField.value} (${speakerId})`);
    written.push(`new speaker ${speakerField.value}`);
  }
  // M12: who gives which talk. Each is a stored speaker or a new one, created once.
  const talkFields = chosen.filter((f) => f.key === 'talkSpeaker' && f.talk !== undefined);
  const gives = new Map<ProposedField, string>();
  for (const f of talkFields) {
    let id = f.refId;
    if (!id && speakerField && foldName(speakerField.value) === foldName(f.value)) id = speakerId;
    if (!id) {
      id = (await asField(f, () => createSpeakerFromName(deps.speakers, f.value)))._id;
      done.push(`created speaker ${f.value} (${id})`);
      written.push(`new speaker ${f.value}`);
    }
    gives.set(f, id);
  }
  // What else the note says about one of them is theirs, by the name it gives.
  const about = chosen.find((f) => ABOUT_SPEAKER.has(f.key) && f.about !== undefined)?.about;
  if (!speakerId && about !== undefined)
    speakerId = [...gives].find(([f]) => foldName(f.span) === foldName(about))?.[1];
  const declinedIds = new Set<string>();
  if (talkFields.length > 0)
    for (const id of new Set((event.runOfShow ?? []).flatMap(segmentSpeakers))) {
      const s = await deps.speakers.findById(id);
      if (s?.perEvent.some((p) => p.eventId === event._id && p.status === 'declined'))
        declinedIds.add(id);
    }
  // The talk that length and language go on: this note's speaker, or one already on the event (the proposal names it).
  const duration = of('talkDuration');
  const language = of('talkLanguage');
  const photoField = of('speakerPhoto');
  const affiliation = of('speakerAffiliation');
  const title = of('talkTitle');
  const talkId =
    speakerId ??
    duration?.refId ??
    language?.refId ??
    affiliation?.refId ??
    photoField?.refId ??
    title?.refId;
  // A shared talk's title stays on the speaker who holds it, who may not be the one the note names.
  const titleId = title?.refId ?? talkId;
  const facts = [duration, language, affiliation, title].filter((f) => f !== undefined);
  const factId = (f: ProposedField): string | undefined => (f === title ? titleId : talkId);
  for (const f of facts) if (!factId(f)) skipped.push(`${f.display}: no speaker to put it on`);

  // ---- the event itself, as one write ----
  const at = deps.now().toISOString();
  // M12: the photo sent with the note goes where `event photo` puts one, for a speaker who is (now) on this event.
  const root = deps.root ?? process.cwd();
  let photo: SpeakerPhoto | undefined;
  let photoBack = (): void => undefined;
  if (photoField) {
    const onEvent =
      talkId !== undefined &&
      (talkId === speakerId || (event.speakers ?? []).some((t) => t.speakerId === talkId));
    if (talkId && onEvent) {
      const f = storePhoto(event._id, talkId, resolve(root, photoField.value), {
        root,
        now: deps.now(),
      });
      photoBack = f.putBack;
      photo = {
        path: f.path,
        ...(f.original ? { original: f.original } : {}),
        addedAt: at,
        source: photoSource(at.slice(0, 10)),
      };
    } else skipped.push('photo: the speaker is not on this event (confirm the speaker too)');
  }
  const source = note.fieldSourceOf;
  const byPath: Record<string, WriteSource> = {};
  for (const f of chosen)
    for (const path of pathsOf(f, f === title ? titleId : talkId, speakerId, coHostOrg?._id))
      byPath[path] ??= spanSource(f);
  for (const [f, id] of gives) byPath[talkPath(id)] ??= spanSource(f);
  // Fields that live on the organisation or the speaker only (an address, a venue contact, a confirmation) leave the
  // event as it is: an empty patch is refused by the repository, and there is nothing to write.
  const ON_EVENT: ReadonlySet<ProposedField['key']> = new Set([
    'date',
    'startTime',
    'endTime',
    'city',
    'venue',
    'online',
    'capacity',
    'coHost',
    'foodProvided',
    'speaker',
    'talkDuration',
    'talkLanguage',
    'talkTitle',
    'speakerAffiliation',
    'speakerPhoto',
    'talkSpeaker',
    'contactDetail',
    'notesLineRemoved',
    'coHostRemoved',
    'venueRemoved',
    'capacityRemoved',
  ]);
  // A photo that was not stored leaves nothing to write: an empty patch is refused.
  const onEvent = chosen.some((f) => ON_EVENT.has(f.key) && (f !== photoField || photo));
  if (onEvent)
    await declareWrite({ via, proposalId: note.proposalId, source: note.whole, byPath }, () =>
      deps.admin.patch(event._id, (ev): EventPatch => {
        if (ev.version !== base) throw new StaleProposalError();
        const p: EventPatch = {};
        const date = of('date');
        const start = of('startTime');
        const end = of('endTime');
        const localDay =
          date?.value ?? (ev.date ? utcToLocal(ev.date, deps.timeZone).day : undefined);
        const startAt =
          start?.value ??
          ev.startTime ??
          (ev.date ? utcToLocal(ev.date, deps.timeZone).time : undefined);
        if ((date || start) && localDay)
          p.date = localToUtcIso(localDay, startAt ?? '00:00', deps.timeZone);
        if (start) p.startTime = start.value;
        if (end) p.endTime = end.value;
        const city = of('city');
        if (city) p.city = city.value;
        const unset: string[] = [];
        const venueGone = of('venueRemoved');
        const goneIsCurrent = venueGone !== undefined && venueGone.refId === ev.venueOrganisationId;
        if (venueField && venue) {
          p.venueOrganisationId = venue._id;
          const { contactId: _c, arrivalTime: _a, ...rest } = ev.venue ?? { mode: 'tbc' as const };
          p.venue = {
            // The old venue's person and setup time mean nothing at the new one.
            ...(goneIsCurrent ? rest : (ev.venue ?? {})),
            mode: ev.venue?.mode === 'virtual' ? 'virtual' : 'physical',
          };
        } else if (goneIsCurrent) {
          // M8: the link goes, and with it that venue's contact and arrival time; physical becomes TBC.
          unset.push('venueOrganisationId');
          p.venue = { mode: ev.venue?.mode === 'virtual' ? 'virtual' : 'tbc' };
        }
        if (of('capacityRemoved') && ev.capacity) unset.push('capacity');
        if (of('online')) p.venue = { ...(p.venue ?? ev.venue ?? {}), mode: 'virtual' };
        const capacity = of('capacity');
        if (capacity) p.capacity = { value: Number(capacity.value), source: source(capacity) };
        // M8: what a Replaces takes off is its own lines (coHostRemoved), each ticked or not; a proposal stored
        // before them (no listOtherIds) still replaces as it said.
        const legacyReplace =
          coHostField?.listMode === 'replace' && coHostField.listOtherIds === undefined;
        const removedHosts = new Set(
          chosen.filter((f) => f.key === 'coHostRemoved').map((f) => f.refId),
        );
        let hosts = ev.coHostOrganisationIds;
        if (coHostOrg && !hosts.includes(coHostOrg._id))
          hosts = legacyReplace ? [coHostOrg._id] : [...hosts, coHostOrg._id];
        if (removedHosts.size > 0) hosts = hosts.filter((id) => !removedHosts.has(id));
        if (hosts !== ev.coHostOrganisationIds) p.coHostOrganisationIds = hosts;
        const food = of('foodProvided');
        if (food) p.listing = { ...(ev.listing ?? {}), foodProvided: food.value === 'true' };

        let talks: EventSpeaker[] = ev.speakers ?? [];
        if (speakerField && speakerId && !talks.some((t) => t.speakerId === speakerId))
          talks = [
            // Replaces: the other talks leave this event's record (the speakers themselves stay stored).
            ...(speakerField.listMode === 'replace' ? [] : talks),
            { speakerId },
          ];
        if (talkFields.length > 0) {
          for (const id of gives.values())
            if (!talks.some((t) => t.speakerId === id)) talks = [...talks, { speakerId: id }];
          const isOut = (id: string): boolean => declinedIds.has(id);
          let ros = ev.runOfShow ?? [];
          for (const n of new Set(talkFields.map((f) => f.talk ?? 0))) {
            const now = numberedTalks(ros, isOut)[n - 1]?.speakerIds ?? [];
            // One the note names for the talk they already give stays on it, ticked or not.
            const ids = note.fields
              .filter((f) => f.key === 'talkSpeaker' && f.talk === n)
              .map((f) => gives.get(f) ?? (f.refId && now.includes(f.refId) ? f.refId : undefined))
              .filter((id): id is string => id !== undefined);
            ros = assignTalk(ros, isOut, n, ids);
          }
          p.runOfShow = ros;
        }
        if (facts.length > 0)
          talks = talks.map((t) => ({
            ...t,
            ...(t.speakerId === talkId
              ? {
                  ...(duration ? { durationMinutes: Number(duration.value) } : {}),
                  ...(language ? { language: language.value } : {}),
                  ...(affiliation ? { affiliation: affiliation.value } : {}),
                }
              : {}),
            ...(title && t.speakerId === titleId ? { title: title.value } : {}),
          }));
        if (photo) {
          const taken = photo;
          talks = talks.map((t) => (t.speakerId === talkId ? { ...t, photo: taken } : t));
        }
        if (talks !== (ev.speakers ?? [])) p.speakers = talks;

        const details: ContactDetail[] = chosen
          .filter((f) => f.key === 'contactDetail')
          .map((f) => ({
            // findContactDetails proposed it: an email is the span with an @, anything else it found is a phone number.
            kind: f.span.includes('@') ? 'email' : 'phone',
            value: f.value,
            ...(f.about ? { about: f.about } : {}),
            source: source(f),
          }));
        if (details.length > 0) {
          // Replaces: that person's other detail of the same kind goes; everyone else's stay.
          const replaced = chosen.filter(
            (f) => f.key === 'contactDetail' && f.listMode === 'replace',
          );
          const kept = (ev.contactDetails ?? []).filter(
            (k) =>
              !replaced.some(
                (f) =>
                  f.about !== undefined &&
                  k.about === f.about &&
                  k.kind === (f.span.includes('@') ? 'email' : 'phone'),
              ),
          );
          p.contactDetails = [...kept, ...details];
        }
        const removed = chosen.filter((f) => f.key === 'notesLineRemoved').map((f) => f.value);
        if (removed.length > 0 && ev.notes !== undefined) {
          const kept = ev.notes.split('\n').filter((line) => !removed.includes(line));
          p.notes = kept.join('\n');
        }
        return withUnset(p, unset);
      }),
    ).catch((err: unknown) => {
      photoBack();
      throw err;
    });
  if (onEvent) done.push(`updated event ${event._id}`);
  for (const f of chosen)
    if (
      ![
        'venue',
        'venueAddress',
        'venueContactName',
        'speaker',
        'speakerConfirmed',
        'speakerDeclined',
        'talkDuration',
        'talkLanguage',
        'talkTitle',
        'speakerAffiliation',
        'speakerPhoto',
      ].includes(f.key)
    )
      if (f.key !== 'coHost' || coHostOrg) written.push(f.display);
  if (photoField && photo) written.push(photoField.display);

  // ---- the speaker's status for this event: confirmed, through the pipeline's own transition table ----
  const confirmed = of('speakerConfirmed');
  const confirmId = speakerId ?? confirmed?.refId;
  if (confirmed && confirmId) {
    await asField(confirmed, () =>
      deps.speakers.updateWithRetry(confirmId, (s) => {
        const entry = s.perEvent.find((p) => p.eventId === event._id);
        if (!entry)
          return {
            perEvent: [
              ...s.perEvent,
              { eventId: event._id, status: 'confirmed' as const, updatedAt: at },
            ],
          };
        assertTransition(entry.status, 'confirmed');
        return {
          perEvent: s.perEvent.map((p) =>
            p === entry ? { ...p, status: 'confirmed' as const, updatedAt: at } : p,
          ),
        };
      }),
    );
    done.push(`confirmed speaker ${confirmId} for this event`);
    written.push(confirmed.display);
  } else if (confirmed) skipped.push('confirmation: no speaker to confirm');

  // ---- M8: a speaker who dropped out: declined for this event, through the same table; their talk stays ----
  for (const d of chosen.filter((f) => f.key === 'speakerDeclined')) {
    const id = d.refId;
    if (!id) continue;
    try {
      await asField(d, () =>
        deps.speakers.updateWithRetry(id, (s) => {
          const entry = s.perEvent.find((p) => p.eventId.toLowerCase() === event._id.toLowerCase());
          const next = {
            eventId: event._id,
            status: 'declined' as const,
            updatedAt: at,
            statusReason: d.span,
          };
          if (!entry) return { perEvent: [...s.perEvent, next] };
          assertTransition(entry.status, 'declined');
          return { perEvent: s.perEvent.map((p) => (p === entry ? { ...p, ...next } : p)) };
        }),
      );
    } catch (err) {
      if (err instanceof IllegalTransitionError) {
        skipped.push(`${d.value}: ${err.message}. Nothing written for them.`);
        continue;
      }
      throw err;
    }
    done.push(`declined speaker ${id} for this event`);
    written.push(d.display);
  }

  const after = await deps.admin.find(event._id);
  if (speakerField && speakerId) {
    // On the event is not on a talk: said, or the next note that gives them one looks like the same thing twice.
    const placed = (after.runOfShow ?? []).some((r) => segmentSpeakers(r).includes(speakerId));
    written.push(
      `${speakerField.value} added to this event${placed ? '' : ', with no talk number yet'}`,
    );
  }
  for (const f of facts) {
    const id = factId(f);
    if (!id) continue;
    if ((after.speakers ?? []).some((t) => t.speakerId === id)) written.push(f.display);
    else skipped.push(`${f.display}: the speaker is not on this event (confirm the speaker too)`);
  }
  // M12: as the record now stands, everyone on the talks this note gave, not only those it named.
  const remarks: string[] = [];
  if (gives.size > 0) {
    const given = new Set(gives.values());
    const people = new Map<string, Speaker>();
    for (const id of new Set((after.runOfShow ?? []).flatMap(segmentSpeakers))) {
      const s = await deps.speakers.findById(id);
      if (s) people.set(id, s);
    }
    const status = (id: string) => statusFor(people.get(id), after._id);
    for (const t of numberedTalks(after.runOfShow ?? [], (id) => status(id) === 'declined')) {
      if (!t.speakerIds.some((id) => given.has(id))) continue;
      const line = stillUnconfirmed(
        t.number,
        t.speakerIds
          .filter((id) => !isConfirmedStatus(status(id)))
          .map((id) => people.get(id)?.name ?? id),
      );
      if (line) remarks.push(line);
    }
  }
  return { event: after, written, skipped, remarks };
}

function whole(note: NoteToApply): WriteSource {
  return { kind: 'note', proposalId: note._id, quote: note.payload.text, surface: note.surface };
}
