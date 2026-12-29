import { organisationNamed } from '../domain/event-identity.js';
import type { ContactLite } from './people.js';
import type {
  EventInput,
  EventSpeaker,
  PersonRef,
  RunnerRef,
  RunOfShowKind,
} from '../domain/event.schema.js';
import type { Organisation } from '../domain/organisation.schema.js';
import type { Speaker } from '../domain/speaker.schema.js';
import {
  distinctTitles,
  editDistance,
  foldName,
  type DocSpeaker,
  type Found,
  type FoundText,
  type ParsedEventDocument,
  type Source,
} from './import-document.js';
import { weekdayName } from './local-time.js';

/**
 * M5 §5.1a, second half: what the parsed document PROPOSES, as a list the organiser answers one by one, and what
 * happens with the answers. Code only, no model. Nothing is written by this module: `applyImport` (import-apply.ts)
 * writes exactly the accepted options and nothing else.
 *
 * Rules carried from the spec and from the organiser's answers:
 *  - every value is shown beside the line it came from;
 *  - a title written two ways is a CONFLICT: both are offered, none is preferred, and skipping is allowed;
 *  - the year is never assumed: candidate years are offered with their weekday, and the organiser picks;
 *  - a person in the confirmed list with no talk of their own is proposed as the host talk's presenter, not as a
 *    speaker with empty fields;
 *  - who runs a segment is a co-organiser CONTACT where one matches; free text otherwise, and reported.
 */

export type TalkField = Exclude<keyof EventSpeaker, 'speakerId' | 'photo' | 'deck'>;
export type ListingField = keyof NonNullable<EventInput['listing']>;

export type Effect =
  | { t: 'day'; day: string }
  | { t: 'event'; field: 'city' | 'startTime' | 'endTime'; value: string }
  | { t: 'listing'; field: ListingField; value: string | boolean }
  /** One line of the listing's closing text: offered line by line, because free text after the details may be anything. */
  | { t: 'outroLine'; index: number; value: string }
  | { t: 'venueOrg'; organisationId: string }
  | { t: 'createVenueOrg'; name: string; address: string }
  | { t: 'coHost'; organisationId: string }
  | { t: 'speakerIdentity'; key: string; speakerId: string }
  | { t: 'createSpeaker'; key: string; name: string; linkedin?: string }
  | { t: 'speakerLinkedin'; key: string; url: string }
  | { t: 'talk'; key: string; field: TalkField; value: string | number }
  | { t: 'presenter'; ref: PersonRef }
  | {
      t: 'runOfShow';
      position: number;
      kind: RunOfShowKind;
      speakerKey?: string;
      runBy: RunnerRef;
    };

export interface Option {
  display: string;
  sources: Source[];
  effects: Effect[];
}

export interface Proposal {
  key: string;
  /** Who it is for, in the order the organiser reads them. */
  group: string;
  label: string;
  /** One option: accept or reject. Several: pick one, or skip. */
  options: Option[];
  note?: string;
}

export interface ImportReport {
  /** Lines of the document with nowhere to go in the record. The real output of the import. */
  unplaced: (Source & { reason: string })[];
  /** Things the document refers to and does not contain. */
  absent: string[];
  /** People named only as free text: add them as contacts, then they can be referenced. */
  freeTextPeople: { name: string; where: string }[];
  /** Read and recognised as structure (headings, separators, labels). Listed so nothing vanishes silently. */
  structure: Source[];
}

export interface ImportPlan {
  proposals: Proposal[];
  report: ImportReport;
}

export interface ImportLookups {
  speakers: readonly Pick<Speaker, '_id' | 'name' | 'handles'>[];
  organisations: readonly Pick<Organisation, '_id' | 'name' | 'kind' | 'address' | 'aliases'>[];
  contacts: readonly ContactLite[];
  /** Today, YYYY-MM-DD, to describe candidate years. */
  today: string;
  /** Our own group, never a co-host of itself. */
  ownGroupName: string;
}

const COORGANISER_ROLES = new Set(['coorganiser', 'ex_coorganiser']);

const one = (f: Found<unknown>): Source[] => [f.source];
const many = (f: FoundText): Source[] => f.sources;

function speakerKey(s: DocSpeaker): string {
  return foldName(s.name.value);
}

export function planImport(doc: ParsedEventDocument, lookups: ImportLookups): ImportPlan {
  const proposals: Proposal[] = [];
  const report: ImportReport = {
    unplaced: [...doc.unplaced],
    absent: [],
    freeTextPeople: [],
    structure: [...doc.structure],
  };

  // ---- when ----
  if (doc.date) {
    const { day, month, year, source } = doc.date;
    const pad = (n: number): string => String(n).padStart(2, '0');
    const years = year !== undefined ? [year] : candidateYears(lookups.today);
    const dayOf = (y: number): string => `${String(y)}-${pad(month)}-${pad(day)}`;
    proposals.push({
      key: 'date',
      group: 'Event',
      label: year !== undefined ? 'Date' : 'Date: the document gives no year. Pick one',
      options: years.map((y) => ({
        display: `${dayOf(y)} (${weekdayName(dayOf(y))})`,
        sources: [source],
        effects: [{ t: 'day', day: dayOf(y) }],
      })),
      ...(year === undefined
        ? {
            note: `No year in the document. Candidates are the year before and the year of today (${lookups.today}) and the next; nothing is assumed.`,
          }
        : {}),
    });
  } else report.absent.push('the event date');
  for (const [field, f] of [
    ['startTime', doc.startTime],
    ['endTime', doc.endTime],
    ['city', doc.city],
  ] as const) {
    if (f)
      proposals.push({
        key: field,
        group: 'Event',
        label: field,
        options: [
          { display: f.value, sources: one(f), effects: [{ t: 'event', field, value: f.value }] },
        ],
      });
  }

  // ---- where ----
  if (doc.venueName) {
    const name = doc.venueName;
    const stored = organisationNamed(lookups.organisations, name.value);
    if (stored) {
      const addrNote =
        doc.venueAddress && stored.address !== doc.venueAddress.value
          ? `The document's address "${doc.venueAddress.value}" differs from the stored one ("${stored.address ?? 'none'}"): the stored organisation is not changed by the import.`
          : undefined;
      proposals.push({
        key: 'venue',
        group: 'Event',
        label: 'Venue (a stored organisation)',
        options: [
          {
            display: `${stored.name} (${stored._id})${stored.address ? `, ${stored.address}` : ''}`,
            sources: one(name),
            effects: [{ t: 'venueOrg', organisationId: stored._id }],
          },
        ],
        ...(addrNote ? { note: addrNote } : {}),
      });
    } else {
      proposals.push({
        key: 'venue',
        group: 'Event',
        label: 'Venue: no stored organisation has this name. Create it',
        options: [
          {
            display: `new venue organisation "${name.value}"${doc.venueAddress ? `, address "${doc.venueAddress.value}"` : ''}`,
            sources: one(name),
            effects: [
              { t: 'createVenueOrg', name: name.value, address: doc.venueAddress?.value ?? '' },
            ],
          },
        ],
      });
    }
  } else report.absent.push('the venue');

  // ---- collaboration: stored organisations the headline or description names ----
  const prose = [doc.listing.headline, doc.listing.description].filter(
    (x): x is Found<string> | FoundText => x !== undefined,
  );
  const proseSources = prose.flatMap((p) => ('sources' in p ? p.sources : [p.source]));
  const proseText = foldName(prose.map((p) => p.value).join(' '));
  const venueFold = doc.venueName ? foldName(doc.venueName.value) : '';
  for (const o of lookups.organisations) {
    if (o.kind !== 'user_group' && o.kind !== 'company') continue;
    const n = foldName(o.name);
    if (n === foldName(lookups.ownGroupName) || n === venueFold) continue;
    if (![o.name, ...(o.aliases ?? [])].some((x) => proseText.includes(foldName(x)))) continue;
    proposals.push({
      key: `cohost:${o._id}`,
      group: 'Event',
      label: 'Co-host (named in the listing text)',
      options: [
        {
          display: `${o.name} (${o.kind}, ${o._id})`,
          sources: proseSources.filter((s) => foldName(s.line).includes(n)),
          effects: [{ t: 'coHost', organisationId: o._id }],
        },
      ],
    });
  }

  // ---- listing ----
  const listingFields: [ListingField, Found<string> | Found<boolean> | FoundText | undefined][] = [
    ['headline', doc.listing.headline],
    ['description', doc.listing.description],
    ['foodProvided', doc.listing.foodProvided],
    ['registrationRestricted', doc.listing.registrationRestricted],
    ['registrationNotice', doc.listing.registrationNotice],
    ['registrationUrl', doc.listing.registrationUrl],
    ['speakerFormUrl', doc.listing.speakerFormUrl],
    ['communityPageUrl', doc.listing.communityPageUrl],
    ['free', doc.listing.free],
  ];
  for (const [field, f] of listingFields) {
    if (!f) continue;
    const sources = 'sources' in f ? many(f) : one(f);
    proposals.push({
      key: `listing.${field}`,
      group: 'Listing',
      label: field,
      options: [
        {
          display: typeof f.value === 'boolean' ? (f.value ? 'yes' : 'no') : f.value,
          sources,
          effects: [{ t: 'listing', field, value: f.value }],
        },
      ],
    });
  }
  // The closing text: every line its own proposal. A line rejected here had nowhere to go (unplacedAfter).
  (doc.listing.outro?.sources ?? []).forEach((src, index) => {
    proposals.push({
      key: `listing.outro:${String(index)}`,
      group: 'Listing',
      label: `closing text, line ${String(index + 1)} (free text after the details: reject what is not listing text)`,
      options: [
        {
          display: src.line,
          sources: [src],
          effects: [{ t: 'outroLine', index, value: src.line }],
        },
      ],
    });
  });
  if (!doc.listing.registrationUrl)
    report.absent.push(
      'the registration link: the document says "Register now" but holds no registration URL',
    );

  // ---- speakers and the host presenter ----
  const talkers = doc.speakers.filter((s) => s.hasBlock || s.titles.length > 0);
  const presenters = doc.speakers.filter((s) => !s.hasBlock && s.titles.length === 0);
  for (const s of talkers) proposals.push(...speakerProposals(s, lookups));
  const hostTalk = doc.runOfShow.find((r) => r.kind === 'host_talk');
  for (const p of presenters) {
    const stored = lookups.speakers.find((x) => foldName(x.name) === foldName(p.name.value));
    const ref: PersonRef = stored ? { speakerId: stored._id } : { name: p.name.value };
    if (!stored) report.freeTextPeople.push({ name: p.name.value, where: 'host talk presenter' });
    proposals.push({
      key: `presenter:${speakerKey(p)}`,
      group: 'Run of show',
      label: hostTalk
        ? "Listed as a confirmed speaker with no talk: the host talk's presenter, not a speaker"
        : 'Listed as a confirmed speaker with no talk, and the run of show has no host talk to attach them to',
      options: hostTalk
        ? [
            {
              display: stored
                ? `${stored.name} (stored speaker ${stored._id}) presents the host talk`
                : `"${p.name.value}" (stored nowhere: free text) presents the host talk`,
              sources: [p.name.source, hostTalk.source],
              effects: [{ t: 'presenter', ref }],
            },
          ]
        : [],
    });
    if (!hostTalk)
      report.unplaced.push({
        ...p.name.source,
        reason: 'a confirmed speaker with no talk, and no host talk in the run of show',
      });
  }

  // ---- run of show ----
  const docKeys = talkers.map((s) => ({ key: speakerKey(s), name: s.name.value }));
  doc.runOfShow.forEach((r, position) => {
    const runner = matchRunner(r.runByName, lookups.contacts);
    if (!('contactId' in runner))
      report.freeTextPeople.push({
        name: r.runByName,
        where: `runs run-of-show segment ${String(position + 1)}`,
      });
    let speakerKeyMatch: { key: string; name: string; approximate: boolean } | undefined;
    if (r.kind === 'speaker' && r.speakerName) {
      const exact = docKeys.find((k) => k.key === foldName(r.speakerName ?? ''));
      const near = docKeys
        .map((k) => ({ ...k, d: editDistance(k.key, foldName(r.speakerName ?? '')) }))
        .filter((k) => k.d <= 2)
        .sort((a, b) => a.d - b.d);
      if (exact) speakerKeyMatch = { ...exact, approximate: false };
      else if (near.length === 1 && near[0])
        speakerKeyMatch = { key: near[0].key, name: near[0].name, approximate: true };
    }
    const who =
      r.kind === 'speaker'
        ? speakerKeyMatch
          ? `${speakerKeyMatch.name}${speakerKeyMatch.approximate ? ` (written "${r.speakerName ?? ''}": matched approximately)` : ''}`
          : `"${r.speakerName ?? ''}" (matches none of the document's speakers: the segment is kept without a speaker)`
        : '';
    proposals.push({
      key: `runOfShow:${String(position)}`,
      group: 'Run of show',
      label: `Segment ${String(position + 1)}: ${r.kind}`,
      options: [
        {
          display: `${r.kind}${who ? ` ${who}` : ''}, run by ${describeRunner(runner, lookups.contacts)}`,
          sources: [r.source],
          effects: [
            {
              t: 'runOfShow',
              position,
              kind: r.kind,
              ...(speakerKeyMatch ? { speakerKey: speakerKeyMatch.key } : {}),
              runBy: runner,
            },
          ],
        },
      ],
    });
  });

  return { proposals, report };
}

function speakerProposals(s: DocSpeaker, lookups: ImportLookups): Proposal[] {
  const key = speakerKey(s);
  const group = `Speaker: ${s.name.value}`;
  const out: Proposal[] = [];
  const stored = lookups.speakers.filter((x) => foldName(x.name) === key);
  if (stored.length === 1 && stored[0]) {
    const sp = stored[0];
    out.push({
      key: `speaker:${key}`,
      group,
      label: 'Who: a stored speaker, confirmed for this event',
      options: [
        {
          display: `${sp.name} (${sp._id})`,
          sources: [s.name.source],
          effects: [{ t: 'speakerIdentity', key, speakerId: sp._id }],
        },
      ],
      note: 'Rejecting this drops every field below for this speaker.',
    });
    if (s.linkedin) {
      const have = sp.handles.linkedin;
      if (have === undefined)
        out.push({
          key: `speaker:${key}:linkedin`,
          group,
          label: 'LinkedIn, onto the speaker (their one home for it): they have none',
          options: [
            {
              display: s.linkedin.value,
              sources: one(s.linkedin),
              effects: [{ t: 'speakerLinkedin', key, url: s.linkedin.value }],
            },
          ],
        });
      else if (have !== s.linkedin.value)
        out.push({
          key: `speaker:${key}:linkedin`,
          group,
          label: 'LinkedIn: the document and the stored speaker disagree. Nothing is changed',
          options: [],
          note: `stored ${have}, document ${s.linkedin.value}`,
        });
    }
  } else {
    out.push({
      key: `speaker:${key}`,
      group,
      label:
        stored.length > 1
          ? `Who: ${String(stored.length)} stored speakers have this name. Create a new one, or reject and link by hand`
          : 'Who: not a stored speaker. Create the person from their name and LinkedIn',
      options: [
        {
          display: `new speaker "${s.name.value}"${s.linkedin ? `, LinkedIn ${s.linkedin.value}` : ''}`,
          sources: [s.name.source, ...(s.linkedin ? [s.linkedin.source] : [])],
          effects: [
            {
              t: 'createSpeaker',
              key,
              name: s.name.value,
              ...(s.linkedin ? { linkedin: s.linkedin.value } : {}),
            },
          ],
        },
      ],
      note: 'Rejecting this drops every field below for this speaker.',
    });
  }

  const titles = distinctTitles(s);
  if (titles.length === 1 && titles[0]) {
    const t = titles[0];
    out.push({
      key: `speaker:${key}:title`,
      group,
      label: 'title',
      options: [
        {
          display: t.value,
          sources: s.titles.map((x) => x.source),
          effects: [{ t: 'talk', key, field: 'title', value: t.value }],
        },
      ],
    });
  } else if (titles.length > 1) {
    out.push({
      key: `speaker:${key}:title`,
      group,
      label: `title: CONFLICT, the document writes it ${String(titles.length)} ways. Pick one, or skip`,
      options: titles.map((t) => ({
        display: t.value,
        sources: s.titles.filter((x) => x.value === t.value).map((x) => x.source),
        effects: [{ t: 'talk', key, field: 'title', value: t.value }],
      })),
    });
  }
  const talk: [TalkField, Found<string> | Found<number> | FoundText | undefined][] = [
    ['affiliation', s.affiliation],
    ['language', s.language],
    ['abstract', s.abstract],
    ['aboutTheAuthor', s.aboutTheAuthor],
    ['durationMinutes', s.durationMinutes],
  ];
  for (const [field, f] of talk) {
    if (!f) continue;
    out.push({
      key: `speaker:${key}:${field}`,
      group,
      label: field,
      options: [
        {
          display: String(f.value),
          sources: 'sources' in f ? many(f) : one(f),
          effects: [{ t: 'talk', key, field, value: f.value }],
        },
      ],
    });
  }
  return out;
}

function matchRunner(name: string, contacts: ImportLookups['contacts']): RunnerRef {
  const n = foldName(name);
  const matches = contacts.filter((c) => {
    if (!c.role || !COORGANISER_ROLES.has(c.role) || !c.name) return false;
    const full = foldName(c.name);
    return full === n || full.split(' ')[0] === n;
  });
  return matches.length === 1 && matches[0] ? { contactId: matches[0]._id } : { name };
}

function describeRunner(r: RunnerRef, contacts: ImportLookups['contacts']): string {
  if (r.contactId !== undefined) {
    const c = contacts.find((x) => x._id === r.contactId);
    return `${c?.name ?? r.contactId} (contact, ${c?.role ?? '?'})`;
  }
  if (r.organiser) return 'the organiser (config)';
  return `"${r.name ?? ''}" (no co-organiser contact matches: free text)`;
}

function candidateYears(today: string): number[] {
  const y = Number(today.slice(0, 4));
  return [y - 1, y, y + 1];
}

/**
 * The report's "could not place" list, completed with the organiser's answers: a closing-text line they rejected is a
 * line of the document with nowhere to go.
 */
export function unplacedAfter(
  plan: ImportPlan,
  chosen: ReadonlyMap<string, number>,
): ImportReport['unplaced'] {
  const rejected = plan.proposals
    .filter((p) => p.key.startsWith('listing.outro:') && !chosen.has(p.key))
    .flatMap((p) =>
      (p.options[0]?.sources ?? []).map((s) => ({ ...s, reason: 'rejected as listing text' })),
    );
  return [...plan.report.unplaced, ...rejected].sort((a, b) => a.paragraph - b.paragraph);
}
