import type { Event } from './event.schema.js';

/**
 * M4d: what identifies an event in mail, matched in code and nowhere else. No model, no fuzziness, no date
 * proximity: an alias either appears in a subject or it does not, a token either appears in a body or it does not.
 */

/** Lower-cased, every run of whitespace one space, trimmed. "LISBON - NOV  2026" and "lisbon - nov 2026" are equal. */
export function normaliseForMatch(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** The subject contains the alias as a whole substring, after normalising both. */
export function subjectHasAlias(subject: string, alias: string): boolean {
  const a = normaliseForMatch(alias);
  return a !== '' && normaliseForMatch(subject).includes(a);
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The body contains the token on its own: not preceded or followed by a letter or a digit, so the pulse id
 * 12345678901 does not match inside 112345678901 and `evt-AB12CD34` does not match inside `evt-AB12CD345`.
 * Case-sensitive: platform ids are.
 */
export function bodyHasToken(body: string, token: string): boolean {
  const t = token.trim();
  if (t === '') return false;
  return new RegExp(`(?<![A-Za-z0-9])${escapeRe(t)}(?![A-Za-z0-9])`).test(body);
}

/** Events that can be linked to: anything not cancelled. */
export function isLinkable(event: Pick<Event, 'phase'>): boolean {
  return event.phase !== 'cancelled';
}

export interface IdentifierConflict {
  kind: 'alias' | 'externalId';
  value: string;
  /** The records (events, or organisations) that would share it. */
  ownerIds: string[];
}

/** Anything identified by aliases (and, for events, external ids): events and organisations alike. */
export interface Identified {
  _id: string;
  aliases?: readonly string[] | undefined;
  externalIds?: readonly string[] | undefined;
}

/**
 * The write rule for aliases and external ids, over the whole set of records as it would be after the write:
 * the same alias (normalised) or the same external id on two records fails the whole write, naming both. Length is
 * checked by the schema (IdentifierSchema). Cancelled events count: their identifiers are still theirs. Used for
 * events and, M6, for organisations (whose names count as aliases: see organisationIdentifiers).
 */
export function identifierConflicts(records: readonly Identified[]): IdentifierConflict[] {
  const conflicts: IdentifierConflict[] = [];
  const check = (kind: IdentifierConflict['kind'], key: (v: string) => string): void => {
    const owners = new Map<string, { value: string; ids: Set<string> }>();
    for (const e of records) {
      for (const v of (kind === 'alias' ? e.aliases : e.externalIds) ?? []) {
        const k = key(v);
        const o = owners.get(k) ?? { value: v, ids: new Set<string>() };
        o.ids.add(e._id);
        owners.set(k, o);
      }
    }
    for (const o of owners.values()) {
      if (o.ids.size > 1) conflicts.push({ kind, value: o.value, ownerIds: [...o.ids].sort() });
    }
  };
  check('alias', normaliseForMatch);
  check('externalId', (v) => v.trim());
  return conflicts;
}

/**
 * M6: an organisation is identified by its name AND its aliases ("Lisbon JUG" for "Java User Group Lisbon"), under the
 * same rule as an event's aliases: no alias may be another organisation's name or alias.
 */
export function organisationIdentifiers(o: {
  _id: string;
  name: string;
  aliases?: readonly string[] | undefined;
}): Identified {
  return { _id: o._id, aliases: [o.name, ...(o.aliases ?? [])] };
}

/** The stored organisation a written name refers to: its name or one of its aliases, accents and case folded. */
export function organisationNamed<
  T extends { name: string; aliases?: readonly string[] | undefined },
>(organisations: readonly T[], written: string): T | undefined {
  const k = foldForName(written);
  if (k === '') return undefined;
  return organisations.find((o) =>
    [o.name, ...(o.aliases ?? [])].some((n) => foldForName(n) === k),
  );
}

/** Accents and case folded, whitespace collapsed: "Lisbon  JÜG" and "lisbon jug" are one name. */
export function foldForName(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}
