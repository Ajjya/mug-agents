import { senderOnList } from './rules.js';
import { type ContactRole, INTENT_BY_ROLE, type InboundMessage } from '../domain/inbox.schema.js';

/**
 * Senders with no role, and a PROPOSED role with the evidence for it. Pure: no I/O, and nothing here (or in its
 * caller) writes a contact. Who a sender is to us is the one thing the system must not guess: an auto-assigned
 * wrong role is worse than none, because it silences the model instead of asking it. A proposal becomes a role
 * only when a human runs `set-role` or `import-roles`.
 */

export type Signal = 'thread company' | 'address domain' | 'repeated triage intent';

export interface Evidence {
  signal: Signal;
  /** One role when the signal points one way; several when it disagrees with itself. */
  roles: ContactRole[];
  detail: string;
}

export interface RolelessSender {
  address: string;
  name: string | undefined;
  messages: number;
  latestAt: string;
  latestSubject: string;
  /** Strongest first. */
  evidence: Evidence[];
  /** On the document-share list: no evidence is gathered and nothing is proposed. */
  documentShare: boolean;
  /** Set only when every signal that fired points to the same single role. */
  proposal: ContactRole | undefined;
}

export interface RoleInputs {
  messages: readonly InboundMessage[];
  contactRoles: ReadonlyMap<string, ContactRole>;
  speakerEmails: ReadonlySet<string>;
  /** A share-notification transport is not a someone: no role is ever proposed for one. */
  documentShareSenders: readonly string[];
  /** The organiser's own addresses: never listed, and not counted as company in a thread. */
  ownAddresses: readonly string[];
}

/** A domain shared by unrelated senders (a mail provider, google.com's many robots) says nothing about who one is. */
const PUBLIC_MAIL_DOMAINS = new Set([
  'google.com',
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'yahoo.com',
  'icloud.com',
  'me.com',
  'proton.me',
  'protonmail.com',
  'aol.com',
  'gmx.com',
  'sapo.pt',
]);

const REPEATS = 3;

// `other` is what a role-less person gets; three of those say nothing about who they are.
const ROLE_BY_INTENT = new Map<string, ContactRole>(
  Object.entries(INTENT_BY_ROLE)
    .filter(([, intent]) => intent !== 'other')
    .map(([role, intent]) => [intent, role as ContactRole]),
);

const lower = (a: string): string => a.trim().toLowerCase();
const domainOf = (a: string): string => a.slice(a.lastIndexOf('@') + 1);
const unique = <T>(xs: readonly T[]): T[] => [...new Set(xs)];

export function rolelessSenders(input: RoleInputs): RolelessSender[] {
  const own = new Set(input.ownAddresses.map(lower));
  const roleOf = (a: string): ContactRole | undefined =>
    input.contactRoles.get(a) ?? (input.speakerEmails.has(a) ? 'speaker' : undefined);

  const bySender = new Map<string, InboundMessage[]>();
  const threads = new Map<string, Set<string>>();
  for (const m of input.messages) {
    const from = lower(m.from.address);
    const people = threads.get(m.threadId) ?? new Set<string>();
    for (const p of [m.from, ...m.to, ...(m.cc ?? [])]) people.add(lower(p.address));
    threads.set(m.threadId, people);
    if (own.has(from) || roleOf(from) !== undefined) continue;
    bySender.set(from, [...(bySender.get(from) ?? []), m]);
  }

  const threadCompany = (address: string, mine: readonly InboundMessage[]): Evidence | null => {
    const others = unique(mine.flatMap((m) => [...(threads.get(m.threadId) ?? [])])).filter(
      (a) => a !== address && !own.has(a),
    );
    // EVERY other participant must have a role: one unknown person and the company says nothing.
    if (others.length === 0 || others.some((a) => roleOf(a) === undefined)) return null;
    return {
      signal: 'thread company',
      roles: unique(others.map((a) => roleOf(a) as ContactRole)),
      detail: `other participants in its threads: ${others.map((a) => `${a} is ${String(roleOf(a))}`).join(', ')}`,
    };
  };

  const sameDomain = (address: string): Evidence | null => {
    const domain = domainOf(address);
    if (PUBLIC_MAIL_DOMAINS.has(domain)) return null;
    const known = unique([...input.contactRoles.keys(), ...input.speakerEmails]).filter(
      (a) => a !== address && !own.has(a) && domainOf(a) === domain,
    );
    if (known.length === 0) return null;
    return {
      signal: 'address domain',
      roles: unique(known.map((a) => roleOf(a) as ContactRole)),
      detail: `at ${domain}: ${known.map((a) => `${a} is ${String(roleOf(a))}`).join(', ')}`,
    };
  };

  const repeatedIntent = (mine: readonly InboundMessage[]): Evidence | null => {
    const counts = new Map<string, number>();
    for (const m of mine) {
      const t = m.triage;
      // Only what a MODEL said: a rule's or a lookup's intent is not a second opinion.
      if (!t || (t.decidedBy !== undefined && t.decidedBy !== 'model')) continue;
      counts.set(t.intent, (counts.get(t.intent) ?? 0) + 1);
    }
    const repeated = [...counts].filter(([i, n]) => n >= REPEATS && ROLE_BY_INTENT.has(i));
    if (repeated.length === 0) return null;
    return {
      signal: 'repeated triage intent',
      roles: unique(repeated.map(([i]) => ROLE_BY_INTENT.get(i) as ContactRole)),
      detail: `the model called ${repeated.map(([i, n]) => `${String(n)} of ${String(mine.length)} messages ${i}`).join(' and ')}`,
    };
  };

  return [...bySender]
    .map(([address, list]): RolelessSender => {
      const mine = [...list].sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
      const latest = mine[mine.length - 1] as InboundMessage;
      const documentShare = senderOnList(address, input.documentShareSenders);
      const evidence = documentShare
        ? []
        : [threadCompany(address, mine), sameDomain(address), repeatedIntent(mine)].filter(
            (e): e is Evidence => e !== null,
          );
      const roles = unique(evidence.flatMap((e) => e.roles));
      return {
        address,
        name: latest.from.name,
        messages: mine.length,
        latestAt: latest.receivedAt,
        latestSubject: latest.subject,
        evidence,
        documentShare,
        proposal: roles.length === 1 ? roles[0] : undefined,
      };
    })
    .sort((a, b) => b.latestAt.localeCompare(a.latestAt) || a.address.localeCompare(b.address));
}

export function formatRolelessSenders(senders: readonly RolelessSender[]): string[] {
  if (senders.length === 0) return ['Senders with no role: none, nothing to assign.'];
  const lines = ['', 'Senders with no role (newest first):'];
  for (const s of senders) {
    lines.push(
      `  ${s.address}  ${s.name ?? '(no name)'}  ${String(s.messages)} message(s)  latest ${s.latestAt.slice(0, 10)}: ${s.latestSubject || '(no subject)'}`,
    );
    if (s.documentShare)
      lines.push('      on the document-share list: not a someone, no role proposed');
    else if (s.proposal) lines.push(`      proposed: ${s.proposal} (not applied)`);
    else if (s.evidence.length > 0)
      lines.push('      CONFLICT, nothing proposed: the signals disagree');
    else lines.push('      no evidence, nothing proposed');
    for (const e of s.evidence)
      lines.push(`        ${e.signal} -> ${e.roles.join(' / ')}: ${e.detail}`);
  }
  lines.push(
    `\n${String(senders.length)} sender(s) with no role. Assign one: npm run inbox -- set-role <address> <role>`,
  );
  return lines;
}
