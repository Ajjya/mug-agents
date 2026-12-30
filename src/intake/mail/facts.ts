import { isDeepStrictEqual } from 'node:util';
import { SPEAKER_TRANSITIONS } from '../../agents/speakers/transitions.js';
import { foldForName, organisationNamed } from '../../domain/event-identity.js';
import type { FieldSource } from '../../domain/event.schema.js';
import type {
  MailFact,
  MailFieldKey,
  MailItem,
  MailSender,
  MailSource,
} from '../../domain/mail.schema.js';
import type { Organisation } from '../../domain/organisation.schema.js';
import type { SpeakerStatus } from '../../domain/speaker.schema.js';
import type { Want } from '../../events/readiness.js';
import type { MailFactRead, MailModelField } from '../../events/suggest.js';
import type { LedgerEntry } from '../../record/ledger.js';
import type { WriteSource } from '../../record/provenance.js';
import { findBankDetails } from '../../privacy/bank-details.js';
import { nearOrganisations, negationCue } from '../note/guards.js';
import {
  isUnlikelyCapacity,
  parseCount,
  parseFood,
  parseMinutes,
  PARSER_READS,
} from '../note/note-values.js';
import { readTime } from '../note/clock.js';

/**
 * M9, pure: from what the model pointed at in a message to a FACT (a value code parsed, with who said it), and from a
 * fact and what the record holds to an ITEM on a proposal, or to nothing.
 *
 *  - The model gives a span and a sentence, both already checked verbatim against the stored body (`readMailFacts`).
 *    The value is parsed from the span here, in code. A text value (a city, a venue name) is the span itself, and it
 *    passes `textValue` or it is refused.
 *  - The negation guard runs on the sentence: a value whose clause says "no longer", "won't", "unable"... is held.
 *  - Rule 1 and the narrow contradiction rule decide whether a fact is offered at all (`decide`).
 */

const FIELD_OF: Record<MailModelField, MailFieldKey> = {
  start_time: 'startTime',
  end_time: 'endTime',
  capacity: 'capacity',
  city: 'city',
  venue_name: 'venue',
  food: 'foodProvided',
  talk_duration: 'talkDuration',
  talk_language: 'talkLanguage',
  speaker_confirmed: 'speakerConfirmed',
};

const LABEL: Record<MailFieldKey, string> = {
  startTime: 'start time',
  endTime: 'end time',
  capacity: 'capacity',
  city: 'city',
  venue: 'venue',
  venueAddress: 'venue address',
  foodProvided: 'food and drinks provided',
  talkDuration: 'talk length',
  talkLanguage: 'talk language',
  speakerConfirmed: 'confirmed to speak',
};
export const fieldLabel = (k: MailFieldKey): string => LABEL[k];

const URL = /\b(?:https?:\/\/|www\.)/i;
const MASK = /\[(?:address|phone|email)\]/i;
// Control characters and markup: never part of a city or a name.
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f<>{}]/;

/**
 * The check a span must pass to be STORED as a text value (a city, a venue name, an address, a language): this is
 * the one place raw words from someone else's mail become a value, so it is narrow. One line, short, no link, no
 * address, no masked text, no markup, no bank detail.
 */
export function textValue(span: string): { ok: true; value: string } | { ok: false; why: string } {
  const v = span.replace(/\s+/g, ' ').trim();
  if (v.length === 0) return { ok: false, why: 'empty' };
  if (v.length > 120) return { ok: false, why: 'longer than 120 characters: not a value' };
  if (URL.test(v)) return { ok: false, why: 'holds a link' };
  if (v.includes('@')) return { ok: false, why: 'holds an address' };
  if (MASK.test(v)) return { ok: false, why: 'is masked text' };
  if (UNSAFE.test(span))
    return { ok: false, why: 'holds a line break, a control character or markup' };
  if (findBankDetails(v).length > 0)
    return { ok: false, why: 'holds something shaped like a bank detail' };
  return { ok: true, value: v };
}

export interface SpeakerOnEvent {
  id: string;
  name: string;
  /** The speaker's stored addresses, read: a confirmation is taken only from one of them. */
  addresses: readonly string[];
  status?: SpeakerStatus | undefined;
}

export interface ParsedFact {
  field: MailFieldKey;
  subjectId?: string;
  value: string;
  display: string;
  alternatives?: string[];
  source: MailSource;
}

export interface FactRefusal {
  field: MailFieldKey;
  span: string;
  sentence: string;
  messageId: string;
  why: string;
}

/**
 * One validated pointer from the model -> a fact, or why not. `fromAddress` is the stored header's address, used only
 * to check that a confirmation comes from the speaker's own address; it is never stored here.
 */
export function parseFact(
  read: MailFactRead,
  ctx: { speakers: readonly SpeakerOnEvent[]; sender: MailSender; fromAddress: string },
): ParsedFact | FactRefusal {
  const field = FIELD_OF[read.field];
  const base = { field, span: read.span, sentence: read.sentence, messageId: read.mail.id };
  const refuse = (why: string): FactRefusal => ({ ...base, why });
  const heldFor = negationCue(read.sentence, read.span, PARSER_READS[field]);
  const source: MailSource = {
    messageId: read.mail.id,
    from: ctx.sender,
    receivedAt: read.mail.receivedAt,
    sentence: read.sentence,
    span: read.span,
    ...(heldFor ? { heldFor } : {}),
  };
  const sp = read.speaker !== undefined ? ctx.speakers[read.speaker] : undefined;
  const fact = (
    value: string,
    display: string,
    extra: Partial<Pick<ParsedFact, 'alternatives' | 'subjectId'>> = {},
  ): ParsedFact => ({ field, value, display, source, ...extra });

  switch (field) {
    case 'startTime':
    case 'endTime': {
      const role = field === 'startTime' ? 'start' : 'end';
      const t = readTime(read.span, read.sentence, role);
      if ('why' in t) return refuse(t.why);
      // The start or the end of a range; a time that is not a range is itself.
      const values = (t.ok ? [t.reading] : t.readings).map((r) =>
        role === 'end' ? (r.end ?? r.start) : r.start,
      );
      const [first = ''] = values;
      return fact(first, `${LABEL[field]}: ${first}`, {
        ...(values.length > 1 ? { alternatives: values } : {}),
      });
    }
    case 'capacity': {
      const n = parseCount(read.span);
      return n.ok ? fact(String(n.value), `capacity: ${String(n.value)}`) : refuse(n.why);
    }
    case 'foodProvided': {
      const f = parseFood(read.span);
      return f.ok
        ? fact(String(f.value), `food and drinks provided: ${f.value ? 'yes' : 'no'}`)
        : refuse('not a yes or a no');
    }
    case 'city':
    case 'venue':
    case 'venueAddress': {
      const t = textValue(read.span);
      return t.ok ? fact(t.value, `${LABEL[field]}: ${t.value}`) : refuse(t.why);
    }
    case 'talkDuration': {
      if (!sp) return refuse('names no speaker on this event');
      const m = parseMinutes(read.span);
      return m.ok
        ? fact(String(m.value), `${sp.name}: talk length ${String(m.value)} minutes`, {
            subjectId: sp.id,
          })
        : refuse(m.why);
    }
    case 'talkLanguage': {
      if (!sp) return refuse('names no speaker on this event');
      const t = textValue(read.span.replace(/^in\s+/i, ''));
      return t.ok
        ? fact(t.value, `${sp.name}: talk in ${t.value}`, { subjectId: sp.id })
        : refuse(t.why);
    }
    case 'speakerConfirmed': {
      if (!sp) return refuse('names no speaker on this event');
      if (!sp.addresses.includes(ctx.fromAddress.toLowerCase()))
        return refuse(
          `a confirmation is taken only from ${sp.name}'s own stored address, and this mail is not from it`,
        );
      if (sp.status !== undefined && !SPEAKER_TRANSITIONS[sp.status].includes('confirmed'))
        return refuse(`${sp.name}'s status "${sp.status}" cannot go to confirmed`);
      return fact('confirmed', `${sp.name}: confirmed for this event`, { subjectId: sp.id });
    }
  }
}

export const isRefusal = (x: ParsedFact | FactRefusal): x is FactRefusal => 'why' in x;

/** Stands in for an address line in a refusal: who sent an address that was not taken is shown, the address is not. */
export const ADDRESS_NOT_SHOWN = '(an address line: not shown)';

/**
 * The postal addresses a message's redaction masked, read in code at ingestion (never by the model), as venue-address
 * facts. Taken only from a sender who is a VENUE contact: anyone else's address (a speaker's home, a sponsor's office)
 * is not the venue's, and is not offered. Each passes the same text check as any text value.
 */
export function addressFacts(
  m: { id: string; receivedAt: string; postalAddresses?: readonly string[] | undefined },
  sender: MailSender,
): (ParsedFact | FactRefusal)[] {
  return (m.postalAddresses ?? []).map((address) => {
    const base = {
      field: 'venueAddress' as const,
      span: address,
      sentence: ADDRESS_NOT_SHOWN,
      messageId: m.id,
    };
    if (sender.role !== 'venue')
      return { ...base, why: 'an address from a sender who is not a venue contact: not taken' };
    const t = textValue(address);
    if (!t.ok) return { ...base, why: `an address that ${t.why}` };
    return {
      field: 'venueAddress',
      value: t.value,
      display: `venue address: ${t.value}`,
      source: {
        messageId: m.id,
        from: sender,
        receivedAt: m.receivedAt,
        sentence: t.value,
        span: t.value,
        readInCode: true,
      },
    };
  });
}

/** Two values are the same fact when they read the same: text values compare as names do, the rest exactly. */
export function sameValue(field: MailFieldKey, a: string, b: string): boolean {
  if (['city', 'venue', 'venueAddress', 'talkLanguage'].includes(field))
    return foldForName(a) === foldForName(b);
  return a === b;
}

// ---- what the record's value rests on --------------------------------------------------------------------------

/** What the stored value of a field was written from: nothing recorded, or a claim with (if known) its date. */
export type Claim = { kind: 'none' } | { kind: 'claim'; label: string; at?: string };

/**
 * The claim behind the value at `path` now: the newest ledger change of that path whose value is still there (the
 * page's own test), else a source stored on the value at write time, else none. A note's claim is dated by its write
 * (a note is written minutes after it is sent); a mail's by the message's own date, through `mailDate`.
 */
export async function claimBehind(
  path: string,
  ledger: readonly LedgerEntry[],
  now: ReadonlyMap<string, unknown>,
  stored: FieldSource | undefined,
  mailDate: (messageId: string) => Promise<string | undefined>,
): Promise<Claim> {
  const under = [...now.keys()].filter((k) => k === path || k.startsWith(`${path}.`));
  for (let i = ledger.length - 1; i >= 0; i--) {
    const entry = ledger[i];
    if (!entry) continue;
    const change = entry.changes.find((c) => c.path === path || c.path.startsWith(`${path}.`));
    if (!change) continue;
    const stillThere = under.every((k) => {
      const c = entry.changes.find((x) => x.path === k);
      return c === undefined || isDeepStrictEqual(c.after, now.get(k));
    });
    if (!stillThere) break;
    return await claimOf(change.source, entry.at, mailDate);
  }
  if (stored && stored.kind !== 'planner_brief') {
    if (stored.kind === 'mail' && stored.messageId) {
      const at = await mailDate(stored.messageId);
      return { kind: 'claim', label: 'a mail', ...(at ? { at } : {}) };
    }
    return { kind: 'claim', label: stored.kind === 'organiser' ? 'you' : stored.kind };
  }
  return { kind: 'none' };
}

async function claimOf(
  s: WriteSource,
  writtenAt: string,
  mailDate: (messageId: string) => Promise<string | undefined>,
): Promise<Claim> {
  switch (s.kind) {
    case 'mail': {
      const at = await mailDate(s.messageId);
      return { kind: 'claim', label: 'a mail', ...(at ? { at } : {}) };
    }
    case 'note':
      return { kind: 'claim', label: 'your note', at: s.writtenAt ?? writtenAt };
    case 'telegram':
      return { kind: 'claim', label: 'your note', at: writtenAt };
    case 'typed':
      return { kind: 'claim', label: 'you, typed', at: writtenAt };
    case 'paste':
      return { kind: 'claim', label: 'your paste', at: writtenAt };
    case 'import':
      return { kind: 'claim', label: `import of ${s.file}`, at: writtenAt };
    case 'receipt':
      return { kind: 'claim', label: 'a receipt', at: writtenAt };
    case 'planner_brief':
      // An estimate, never a claim about this event: a mail may correct it.
      return { kind: 'none' };
    case 'agent':
      return { kind: 'claim', label: s.name, at: writtenAt };
    case 'seed':
      return { kind: 'claim', label: `seed ${s.file}`, at: writtenAt };
  }
}

// ---- rule 1 and the contradiction rule -------------------------------------------------------------------------

export type Decision =
  /** Offer it: the field is empty, or the contradiction is allowed. `replaces` says what it replaces. */
  | { offer: true; replaces?: string; basis: MailItem['basis'] }
  | {
      offer: false;
      why: 'nothing_waits' | 'on_record' | 'suppressed' | 'not_contradicted';
      detail: string;
    };

const dayOf = (iso: string): string => iso.slice(0, 10);

/**
 * Whether a fact is offered now. `want` is the field's entry from `wants()` (undefined: the event has no such field,
 * so nothing waits). A contradiction is offered only when the stored value has no source, or the newest message that
 * states the fact is newer than the claim behind the stored value.
 */
export function decide(
  fact: Pick<MailFact, 'field' | 'value' | 'sources'>,
  want: Want | undefined,
  claim: Claim,
): Decision {
  if (!want || want.consumers.length === 0)
    return { offer: false, why: 'nothing_waits', detail: 'no output waits on this field' };
  const current = want.current;
  if (current === undefined) return { offer: true, basis: {} };
  if (sameValue(fact.field, current, fact.value))
    return { offer: false, why: 'on_record', detail: `the record already says ${current}` };
  if (fact.field === 'venue' || fact.field === 'speakerConfirmed')
    return {
      offer: false,
      why: 'not_contradicted',
      detail: `a ${fact.field === 'venue' ? 'venue' : 'confirmation'} is never contradicted from mail`,
    };
  const newest =
    fact.sources
      .map((s) => s.receivedAt)
      .sort()
      .at(-1) ?? '';
  if (claim.kind === 'none')
    return {
      offer: true,
      replaces: `${current} (no source)`,
      basis: { value: current, source: 'no source' },
    };
  const label = `${claim.label}${claim.at ? `, ${dayOf(claim.at)}` : ''}`;
  if (claim.at !== undefined && newest > claim.at)
    return {
      offer: true,
      replaces: `${current} (${label})`,
      basis: { value: current, source: label },
    };
  return {
    offer: false,
    why: 'suppressed',
    detail: `the record's ${current} rests on ${label}${claim.at ? ', newer than this mail' : ', which has no date to compare'}`,
  };
}

// ---- a fact as an item ---------------------------------------------------------------------------------------------

/**
 * A fact as a proposal item: the note's ProposedField, so the questions, the guard and the writer are the note's own.
 * A venue name resolves to a stored organisation, or asks the near-name question and then whether to create it.
 */
export function itemOf(
  fact: MailFact,
  d: Extract<Decision, { offer: true }>,
  organisations: readonly Organisation[],
): MailItem {
  const first = fact.sources[0] as MailSource;
  const held = fact.sources.find((s) => s.heldFor)?.heldFor;
  const base: MailItem = {
    key: fact.field,
    span: first.span,
    value: fact.value,
    display: fact.display,
    confirmed: false,
    factId: fact._id,
    sources: fact.sources,
    basis: d.basis,
    ...(d.replaces ? { replaces: d.replaces } : {}),
    ...(held ? { heldFor: held } : {}),
    ...(fact.subjectId ? { refId: fact.subjectId } : {}),
    ...(fact.alternatives && fact.alternatives.length > 1
      ? { alternatives: fact.alternatives.map((v) => ({ value: v, display: v })) }
      : {}),
    ...(fact.field === 'capacity' && isUnlikelyCapacity(Number(fact.value))
      ? { unlikely: true }
      : {}),
  };
  if (fact.field !== 'venue') return base;
  const org = organisationNamed(organisations, fact.value);
  if (org)
    return {
      ...base,
      value: org.name,
      refId: org._id,
      display: `venue: ${org.name} (the stored organisation)`,
    };
  const near = nearOrganisations(organisations, fact.value).map((o) => ({
    id: o._id,
    name: o.name,
  }));
  return {
    ...base,
    display: `venue: ${fact.value} (not stored yet)`,
    unknownOrg: true,
    orgKind: 'venue',
    ...(near.length > 0 ? { nearOrgs: near } : {}),
  };
}

/** "Ana Silva (venue) · 12 Nov" */
/** The quote line of a source: the sentence, or an address read in code (which the model never saw). */
export function quoteLine(s: MailSource): string {
  return s.readInCode
    ? `«${s.sentence}» (an address line, read in code: the model saw [address])`
    : `«${s.sentence}»`;
}

export function senderLine(s: MailSource): string {
  const who = `${s.from.display}${s.from.role ? ` (${s.from.role})` : ''}${s.from.unknown ? ' (not a stored contact)' : ''}`;
  return `${who} · ${dayOf(s.receivedAt)}`;
}
