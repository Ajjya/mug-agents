import { deriveActionRequired } from './action.js';
import { findResiduals, refuses, type Residual } from './residual.js';
import { assertGitIgnored } from '../privacy/git-ignored.js';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  AttachmentSchema,
  CONTACT_ROLES,
  type InboundMessage,
  MaterialsSchema,
  MentionsSchema,
  TRIAGE_DECISIONS,
  TRIAGE_INTENTS,
} from '../domain/inbox.schema.js';
import type { SpeakersRepository } from '../repositories/speakers.repository.js';
import type { OrganisationsRepository } from '../repositories/organisations.repository.js';
import { allPages } from '../agents/planner/plan-persistence.js';
import { isStringifiedNothing } from '../domain/inbox.schema.js';
import { senderOnList } from './rules.js';
import { classify, type SenderFacts, type Classification } from './rules.js';
import { PseudonymMapSchema, Pseudonymiser, emptyMap } from './anonymise.js';
import type {
  ContactsRepository,
  ExcludedThreadsRepository,
  InboundMessagesRepository,
} from './repositories.js';
import type { Triager } from './triage.js';

/**
 * The golden set (spec 8), built by CORRECTING, not by writing. `export-golden` turns stored, labelled
 * mail into one file per message: the anonymised body and the model's proposed labels, each field
 * marked "unverified". `check-golden` reports how many are still unverified and the eval refuses to
 * run on a set that is less than fully verified: an unverified label is the model grading itself.
 *
 * Honest about the bias: a set seeded from one model's output anchors on that model. Two things limit
 * it: every field is verified by a human before it counts, and the eval compares OTHER models and
 * configurations against it. Each file records which model seeded it.
 */

export const FIELD_STATUSES = ['unverified', 'verified'] as const;
const field = <T extends z.ZodType>(value: T) =>
  z.object({ value, status: z.enum(FIELD_STATUSES) }).strict();

/** The labels the eval scores. `mentions` and `asks` are not labelled: fabrication is checked in code. */
export const GOLDEN_FIELDS = [
  'intent',
  'sentiment_decision',
  'materials',
  'needs_human',
  'action_required',
] as const;
export type GoldenField = (typeof GOLDEN_FIELDS)[number];

/**
 * What `classify()` reads about the sender, and nothing else. The eval runs the production `classify()` on it, so
 * a message with a known sender role is decided by code, as in production, and the model is asked only for what
 * is left. The address is pseudonymised like the body's. See `FACT_SOURCES` and test/unit/inbox-golden-drift.
 */
export const GoldenSenderSchema = z
  .object({
    /** Pseudonymised, consistently with the body. */
    address: z.string().min(1),
    /** The sender's contact role at export time, if a human set one. */
    role: z.enum(CONTACT_ROLES).optional(),
    /** The sender's address was a seeded speaker's email. */
    isSpeaker: z.boolean(),
    /** The message carried a non-blank List-Unsubscribe header. */
    hasListUnsubscribe: z.boolean(),
    /** The message carried a text/calendar part. */
    hasCalendarPart: z.boolean(),
    /** The sender was on the document-share sender list (the real address was compared, at export). */
    onDocumentShareList: z.boolean(),
    /** The sender was on the relay sender list, INBOX_RELAY_SENDERS (the real address was compared, at export). */
    onRelayList: z.boolean(),
  })
  .strict();
export type GoldenSender = z.infer<typeof GoldenSenderSchema>;
/** A sender block as a file may hold it: one written before the relay list has no `onRelayList` yet. */
const StoredSenderSchema = GoldenSenderSchema.extend({ onRelayList: z.boolean().optional() });
type StoredSender = z.infer<typeof StoredSenderSchema>;

export const GoldenFileSchema = z
  .object({
    id: z.string().min(1),
    /** A real set lives in private/corpus (git-ignored); the committed sample is fictional. */
    source: z.enum(['real', 'fictional']),
    /** The model that proposed the labels, or `hand` for labels written by a person. */
    seededBy: z.string().min(1),
    /**
     * The Gmail message this file was exported from: how export-golden knows the message already has a file in
     * --out. An opaque id, meaningless outside the mailbox. Absent in the committed (fictional) sample.
     */
    sourceGmailId: z.string().min(1).optional(),
    sender: GoldenSenderSchema,
    attachments: z.array(AttachmentSchema),
    /**
     * The stored body (quoted history already stripped at ingestion), anonymised; the signature is kept: the
     * eval runs the real redaction on it.
     */
    body: z.string().min(1),
    expected: z
      .object({
        intent: field(z.enum(TRIAGE_INTENTS)),
        sentiment_decision: field(z.enum(TRIAGE_DECISIONS)),
        materials: field(MaterialsSchema),
        /** The model's safety flag: it is unsure, the message is odd, or it holds instructions aimed at it. */
        needs_human: field(z.boolean()),
        /** The organiser must act on or answer this message: it asks for something the agent does not hold. */
        action_required: field(z.boolean()),
      })
      .strict(),
    /** The model's proposed mentions, anonymised, for the human's eyes. Not scored. */
    proposedMentions: MentionsSchema.optional(),
  })
  .strict();
export type GoldenFile = z.infer<typeof GoldenFileSchema>;

/**
 * Where each field `classify()` reads comes from in a golden file. Typed over `keyof SenderFacts`: a field added
 * to `SenderFacts` does not compile until the golden file can supply it (and the drift test then runs `classify`
 * through a recording proxy to catch a field read that is not in this table).
 */
export const FACT_SOURCES: { [K in keyof SenderFacts]-?: (g: GoldenFile) => SenderFacts[K] } = {
  fromAddress: (g) => g.sender.address,
  listUnsubscribe: (g) => (g.sender.hasListUnsubscribe ? '(present)' : undefined),
  hasCalendarPart: (g) => g.sender.hasCalendarPart,
  isSpeaker: (g) => g.sender.isSpeaker,
  contactRole: (g) => g.sender.role,
};

export function senderFactsFromGolden(g: GoldenFile): SenderFacts {
  return {
    fromAddress: FACT_SOURCES.fromAddress(g),
    listUnsubscribe: FACT_SOURCES.listUnsubscribe(g),
    hasCalendarPart: FACT_SOURCES.hasCalendarPart(g),
    isSpeaker: FACT_SOURCES.isSpeaker(g),
    contactRole: FACT_SOURCES.contactRole(g),
  };
}

/** The production `classify()`, fed from the golden file alone. */
export function classifyGolden(g: GoldenFile): Classification {
  return classify(
    senderFactsFromGolden(g),
    g.sender.onDocumentShareList ? [g.sender.address] : [],
    g.sender.onRelayList ? [g.sender.address] : [],
  );
}

// ---- check ---------------------------------------------------------------------------------------

export interface GoldenCheck {
  files: number;
  /** Fields (across all files) still marked "unverified". */
  unverified: number;
  perFile: { name: string; unverified: GoldenField[] }[];
  problems: string[];
  /** Messages per intent, and the majority class: what a constant answer would score. */
  intentCounts: Record<string, number>;
  majority: { intent: string; count: number; share: number } | null;
  ok: boolean;
}

export class GoldenNotVerifiedError extends Error {
  constructor(public readonly check: GoldenCheck) {
    super(
      check.files === 0
        ? 'The golden set is empty: nothing to evaluate.'
        : check.problems.length > 0
          ? `The golden set has ${String(check.problems.length)} invalid file(s): run "inbox check-golden <dir>".`
          : `${String(check.unverified)} golden label(s) are still "unverified": an unverified label is the model grading itself. Correct the files, mark each field "verified", and run "inbox check-golden <dir>".`,
    );
    this.name = 'GoldenNotVerifiedError';
  }
}

export function loadGolden(dir: string): { name: string; golden: GoldenFile }[] {
  return readGoldenDir(dir).loaded;
}

function readGoldenDir(dir: string): {
  loaded: { name: string; golden: GoldenFile }[];
  problems: string[];
} {
  const loaded: { name: string; golden: GoldenFile }[] = [];
  const problems: string[] = [];
  if (!existsSync(dir)) return { loaded, problems: [`${dir} does not exist`] };
  for (const name of readdirSync(dir)
    .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
    .sort()) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    } catch {
      problems.push(`${name}: not valid JSON`);
      continue;
    }
    if (typeof raw === 'object' && raw !== null && !('sender' in raw)) {
      problems.push(
        `${name}: exported before the classify inputs (sender, role, List-Unsubscribe, calendar part) were added to the golden file. Evaluating it would feed the model a partial input: RE-EXPORT it: run "inbox export-golden" again with the same --out and --mapping. That adds the new fields to this file and keeps its labels exactly as they are.`,
      );
      continue;
    }
    const expected = (raw as { expected?: unknown }).expected;
    if (typeof expected === 'object' && expected !== null && !('action_required' in expected)) {
      problems.push(
        `${name}: labelled before action_required existed (its needs_human may mean "the organiser must act"). Run "inbox migrate-golden ${dir}": it renames needs_human to action_required, keeping values and statuses, and adds needs_human: false, verified, for you to review.`,
      );
      continue;
    }
    const sender = (raw as { sender?: unknown }).sender;
    if (typeof sender === 'object' && sender !== null && !('onRelayList' in sender)) {
      problems.push(
        `${name}: exported before the relay sender list (INBOX_RELAY_SENDERS) existed, so whether a platform sender relays a person is unknown. Run "inbox export-golden --out ${dir} --refresh-sender": it adds onRelayList and keeps the labels exactly as they are.`,
      );
      continue;
    }
    const parsed = GoldenFileSchema.safeParse(raw);
    if (parsed.success) loaded.push({ name, golden: parsed.data });
    else {
      problems.push(
        `${name}: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`,
      );
    }
  }
  return { loaded, problems };
}

export function checkGolden(dir: string): GoldenCheck {
  const { loaded, problems } = readGoldenDir(dir);
  const perFile = loaded.map(({ name, golden }) => ({
    name,
    unverified: GOLDEN_FIELDS.filter((f) => golden.expected[f].status !== 'verified'),
  }));
  const unverified = perFile.reduce((n, f) => n + f.unverified.length, 0);
  const intentCounts: Record<string, number> = {};
  for (const { golden } of loaded) {
    const i = golden.expected.intent.value;
    intentCounts[i] = (intentCounts[i] ?? 0) + 1;
  }
  const top = Object.entries(intentCounts).sort((a, b) => b[1] - a[1])[0];
  const ids = loaded.map((l) => l.golden.id);
  if (new Set(ids).size !== ids.length) problems.push('duplicate ids in the set');
  return {
    files: loaded.length,
    unverified,
    perFile,
    problems,
    intentCounts,
    majority: top ? { intent: top[0], count: top[1], share: top[1] / loaded.length } : null,
    ok: loaded.length > 0 && problems.length === 0 && unverified === 0,
  };
}

/**
 * What `inbox check-golden` prints, line by line. The eval prints the same lines when it refuses a set, so the
 * refusal and the check can never disagree about what is wrong.
 */
export function formatGoldenCheck(dir: string, c: GoldenCheck): string[] {
  const lines = [`${String(c.files)} golden file(s) in ${dir}`];
  for (const p of c.problems) lines.push(`  INVALID  ${p}`);
  for (const f of c.perFile.filter((x) => x.unverified.length > 0))
    lines.push(`  unverified  ${f.name}: ${f.unverified.join(', ')}`);
  lines.push(
    `\nUnverified fields: ${String(c.unverified)}`,
    `Messages per intent: ${
      Object.entries(c.intentCounts)
        .map(([k, v]) => `${k} ${String(v)}`)
        .join(', ') || 'none'
    }`,
  );
  if (c.majority) {
    lines.push(
      `Majority-class baseline for intent: ${(c.majority.share * 100).toFixed(0)}% (${c.majority.intent}): any intent accuracy is read against it.`,
      `With ${String(c.files)} messages, one case is ${((1 / c.files) * 100).toFixed(0)}% of a score.`,
    );
  }
  lines.push(
    c.ok
      ? '\nOK: the set is fully verified and the eval will run on it.'
      : '\nNOT evaluable: correct the files and mark every field "verified".',
  );
  return lines;
}

/** The eval's gate. */
export function assertEvaluable(check: GoldenCheck): void {
  if (!check.ok) throw new GoldenNotVerifiedError(check);
}

// ---- sender facts: then and now ------------------------------------------------------------------

export interface SenderSources {
  speakers: SpeakersRepository;
  contacts: ContactsRepository;
  documentShareSenders?: readonly string[];
  relaySenders?: readonly string[];
}

/** The sender block as production would see this message's sender today. */
export async function senderToday(
  sources: SenderSources,
  m: InboundMessage,
  address: string,
): Promise<GoldenSender> {
  const [speaker, contact] = await Promise.all([
    sources.speakers.findByEmail(m.from.address),
    sources.contacts.findByAddress(m.from.address),
  ]);
  return {
    address,
    ...(contact?.role ? { role: contact.role } : {}),
    isSpeaker: speaker !== null,
    hasListUnsubscribe: (m.listUnsubscribe ?? '').trim() !== '',
    hasCalendarPart: m.hasCalendarPart === true,
    onDocumentShareList: senderOnList(m.from.address, sources.documentShareSenders ?? []),
    onRelayList: senderOnList(m.from.address, sources.relaySenders ?? []),
  };
}

const SENDER_FACTS = [
  'role',
  'isSpeaker',
  'hasListUnsubscribe',
  'hasCalendarPart',
  'onDocumentShareList',
  'onRelayList',
] as const;

/** The facts that differ, as `name: old -> new`. `role` is always shown, changed or not. */
export function senderChanges(before: StoredSender, after: GoldenSender): string[] {
  return SENDER_FACTS.filter((f) => before[f] !== after[f]).map(
    (f) => `${f}: ${String(before[f] ?? 'none')} -> ${String(after[f] ?? 'none')}`,
  );
}

export function formatSenderRefresh(r: ExportReport['senderRefreshed'][number]): string {
  const role = `role ${r.before.role ?? 'none'} -> ${r.after.role ?? 'none'}`;
  const others = senderChanges(r.before, r.after).filter((c) => !c.startsWith('role:'));
  return `SENDER REFRESHED ${r.id}: ${[role, ...others].join('; ')}`;
}

export interface SenderStaleness {
  /** Real files compared with today's contacts. */
  checked: number;
  stale: { name: string; changes: string[] }[];
  /** Real files that could not be compared. */
  unchecked: { name: string; reason: string }[];
}

/**
 * A golden file freezes its sender facts, which is right for a golden set. What must not be silent is that
 * production has since learned something: this compares each real file with the contacts and speakers today.
 * Reads only.
 */
export async function senderStaleness(
  dir: string,
  sources: SenderSources & { inbound: InboundMessagesRepository },
): Promise<SenderStaleness> {
  const out: SenderStaleness = { checked: 0, stale: [], unchecked: [] };
  for (const { name, golden } of loadGolden(dir)) {
    if (golden.source === 'fictional') continue;
    const m = golden.sourceGmailId
      ? await sources.inbound.findByGmailId(golden.sourceGmailId)
      : null;
    if (!m) {
      out.unchecked.push({ name, reason: 'no stored message matches this file' });
      continue;
    }
    out.checked++;
    const now = await senderToday(sources, m, golden.sender.address);
    // Header facts and document-share membership are frozen inputs. Who the sender IS is what a human changes, and
    // the relay list is edited by hand too: a sender added to it is decided differently today.
    const changes = senderChanges(golden.sender, now).filter((c) =>
      /^(role|isSpeaker|onRelayList):/.test(c),
    );
    if (changes.length > 0) out.stale.push({ name, changes });
  }
  return out;
}

export function formatSenderStaleness(dir: string, s: SenderStaleness): string[] {
  const lines: string[] = [];
  if (s.stale.length > 0) {
    lines.push(
      `WARNING STALE SENDER FACTS in ${String(s.stale.length)} file(s): production decides these differently today, so a score on them describes a system that no longer exists.`,
      ...s.stale.map((x) => `  stale  ${x.name}: ${x.changes.join('; ')}`),
      `  Rebuild them (labels untouched): npm run inbox -- export-golden --out ${dir} --refresh-sender`,
    );
  } else if (s.checked > 0) {
    lines.push(`Sender facts match the contacts today (${String(s.checked)} file(s) compared).`);
  }
  for (const u of s.unchecked)
    lines.push(`WARNING sender facts NOT CHECKED for ${u.name}: ${u.reason}`);
  return lines;
}

// ---- export --------------------------------------------------------------------------------------

/**
 * The mapping file: stable pseudonyms across runs, and nothing else. Whether a message has been exported is read
 * from --out (a file carrying its `sourceGmailId`), never from here. `exported` is the record older versions kept
 * there; it is read once, to tag the files it names, and is not written back.
 */
export const ExportMapSchema = PseudonymMapSchema.extend({
  exported: z.record(z.string(), z.string()).optional(),
});
export type ExportMap = z.infer<typeof ExportMapSchema>;

export interface ExportDeps {
  inbound: InboundMessagesRepository;
  speakers: SpeakersRepository;
  organisations: OrganisationsRepository;
  contacts: ContactsRepository;
  /** Excluded threads are not exported: nothing further from them is read, triaged or copied. */
  excluded: ExcludedThreadsRepository;
  triager: Triager;
  /** INBOX_DOCUMENT_SHARE_SENDERS: whether a sender is on it is recorded in the golden file. */
  documentShareSenders?: readonly string[];
  /** INBOX_RELAY_SENDERS: likewise. */
  relaySenders?: readonly string[];
}

export interface ExportOptions {
  outDir: string;
  /** The pseudonym mapping, kept out of git. Default: `<outDir>/.pseudonyms.json`. */
  mappingPath?: string;
  limit?: number;
  /**
   * Only messages whose stored triage intent is one of these. Without it nothing changes: `limit` is how
   * many recent messages are read. With it, `limit` is how many matching messages are EXPORTED, because
   * the point is to reach the rare classes in a corpus that is mostly newsletters.
   */
  intents?: readonly string[];
  /** Hosts a human has said are fine to leave in a body (added to the built-in public ones). */
  allowDomains?: readonly string[];
  /**
   * Replace an existing file's body with the one a fresh export would write from the stored message (after
   * `repair-bodies`, say), keeping `expected` exactly. Off by default: the body is then never replaced.
   * A refresh run writes NO new file: a matching message with no file in --out is counted, not exported.
   */
  refreshBodies?: boolean;
  /**
   * Rebuild the sender facts of files already in --out from the contacts and speakers as they are TODAY.
   * `expected` is untouched, values and statuses both, and so is the body. Like a body refresh, writes no new file.
   */
  refreshSender?: boolean;
  /** Relative paths resolve against this (default: the working directory). */
  repoRoot?: string;
  /** --allow-unignored: write where git does not ignore, with a warning. */
  allowUnignored?: boolean;
}

export interface ExportReport {
  written: string[];
  skippedExisting: number;
  /** Messages that already have a file in --out, already current: nothing to add. */
  skippedAlreadyExported: number;
  /**
   * Existing golden files UPGRADED in place: the new fields (the classify inputs) were added and everything
   * else, `expected` above all (values AND statuses), was kept exactly as it stood.
   */
  upgraded: string[];
  /**
   * Of the existing files in the target directory, those whose anonymised body would differ from the one
   * stored in the file today (the anonymiser improved, say). The file's body is NOT changed: these ids are
   * for the human to spot-check; whether a label needs re-verifying is theirs to decide.
   */
  bodyChanged: string[];
  /**
   * With `refreshBodies`: the existing files whose body WAS replaced from the current stored message, with
   * the body's length in characters before and after. `expected` is kept exactly; no status is reset.
   */
  refreshed: { id: string; before: number; after: number }[];
  /** With `refreshSender`: every file whose stored sender facts differed from today's, before and after. */
  senderRefreshed: { id: string; before: StoredSender; after: GoldenSender }[];
  /** With `refreshSender`: files in --out whose sender facts could NOT be rebuilt, and why. */
  senderNotRefreshed: { id: string; reason: string }[];
  /** An existing file that could not be upgraded, left exactly as it was, and why. */
  notUpgraded: { id: string; reason: string }[];
  skippedExcluded: number;
  /**
   * Messages NOT exported because there is no real redacted body to export: the id and the reason, one entry
   * each. A golden file is never written for one of these, and the CLI says so for every one.
   */
  skippedNoRedaction: { id: string; reason: string }[];
  /** With an intent filter: how many messages carried one of the intents (before any other skip). */
  matched: number;
  /**
   * Messages REFUSED because personal data survived anonymisation (something that looks like an email address
   * or a phone number, or a real name the system knows): no file is written for them. Fails closed.
   */
  refusedResidual: { id: string; residuals: Residual[] }[];
  /**
   * Files WRITTEN (or upgraded) with a host the scan does not know as public: a company's website is not personal
   * data, so it warns instead of refusing. The golden file id and the hosts. `allowDomains` silences a host.
   */
  domainWarnings: { id: string; domains: string[] }[];
  /** With `refreshBodies`: matching messages with no file in --out, NOT exported because a refresh only refreshes. */
  notExportedRefreshOnly: number;
  /** Files exported before files carried their message id, tagged with it from the old `exported` record. */
  tagged: string[];
}

/** Why a stored message has no real redacted body (and so cannot be exported), or null when it has one. */
export function redactionProblem(m: { bodyRedacted?: unknown }, raw: string | null): string | null {
  const red = m.bodyRedacted;
  if (typeof red !== 'string') return 'bodyRedacted is missing';
  if (isStringifiedNothing(red))
    return `bodyRedacted is the string "${red.trim()}", not a redacted body`;
  if (red.trim() === '') return 'bodyRedacted is empty: there is nothing to label';
  if (raw !== null && isStringifiedNothing(raw)) {
    return `the stored body is the string "${raw.trim()}", not the message text`;
  }
  return null;
}

const extOf = (filename: string): string => /\.[A-Za-z0-9]{1,8}$/.exec(filename)?.[0] ?? '';

export async function exportGolden(
  deps: ExportDeps,
  options: ExportOptions,
): Promise<ExportReport> {
  const mappingPath = options.mappingPath ?? join(options.outDir, '.pseudonyms.json');
  // Real mail, pseudonymised or not, is written only where git ignores it (src/privacy/git-ignored.ts).
  const guard = {
    ...(options.repoRoot ? { cwd: options.repoRoot } : {}),
    ...(options.allowUnignored ? { allowUnignored: true } : {}),
  };
  assertGitIgnored(options.outDir, { ...guard, directory: true });
  assertGitIgnored(mappingPath, guard);
  mkdirSync(options.outDir, { recursive: true });
  mkdirSync(dirname(mappingPath), { recursive: true });

  const stored: ExportMap = existsSync(mappingPath)
    ? ExportMapSchema.parse(JSON.parse(readFileSync(mappingPath, 'utf8')))
    : emptyMap();
  // Files exported before files carried their message id: tag them from the old record, once, while it is here.
  const tagged = tagLegacyFiles(options.outDir, stored.exported ?? {});
  // THE record of what has been exported: the files in --out. A deleted file is a message that can be exported again.
  const present = filesByMessage(options.outDir);
  const pseud = new Pseudonymiser({
    people: stored.people,
    organisations: stored.organisations,
    addresses: stored.addresses,
    hosts: stored.hosts ?? {},
  });
  /** Personal data refuses the file; a surviving domain only warns. Known real names are checked too. */
  const scan = (text: string): { refused: Residual[]; domains: string[] } => {
    // A key that is ALSO a pseudonym (a fictional name stored as a real one, sample data say) is what the
    // anonymiser writes, not a survivor: checking it would refuse the anonymiser's own output.
    const fictional = new Set(Object.values(pseud.map.people).map((v) => v.toLowerCase()));
    const real = Object.keys(pseud.map.people).filter((k) => !fictional.has(k.toLowerCase()));
    const all = findResiduals(text, options.allowDomains, real);
    return {
      refused: all.filter(refuses),
      domains: [...new Set(all.filter((r) => !refuses(r)).map((r) => r.match.toLowerCase()))],
    };
  };

  // Everyone the system knows about is registered first, so a name that appears only in a body is still replaced.
  for (const s of await allPages((after) =>
    deps.speakers.findMany({ limit: 200, ...(after ? { after } : {}) }),
  )) {
    pseud.learn('person', s.name);
    if (s.preferredName) pseud.learn('person', s.preferredName);
    for (const e of s.emails) pseud.address(e);
  }
  for (const o of await allPages((after) =>
    deps.organisations.findMany({ limit: 200, ...(after ? { after } : {}) }),
  )) {
    pseud.learn('organisation', o.name);
  }
  for (const c of await allPages((after) =>
    deps.contacts.findMany({ limit: 200, ...(after ? { after } : {}) }),
  )) {
    pseud.learn('person', c.name);
    pseud.address(c.address);
  }

  const report: ExportReport = {
    written: [],
    skippedExisting: 0,
    skippedAlreadyExported: 0,
    upgraded: [],
    bodyChanged: [],
    refreshed: [],
    senderRefreshed: [],
    senderNotRefreshed: [],
    notUpgraded: [],
    skippedExcluded: 0,
    skippedNoRedaction: [],
    matched: 0,
    refusedResidual: [],
    domainWarnings: [],
    tagged: [],
    notExportedRefreshOnly: 0,
  };
  const filter = options.intents && options.intents.length > 0 ? new Set(options.intents) : null;
  const buildSender = (m: InboundMessage): Promise<GoldenSender> =>
    senderToday(deps, m, pseud.address(m.from.address));
  const visited = new Set<string>();
  /** Only the sender block changes: no text from the message is written, the pseudonymous address is kept. */
  const refreshSenderOf = async (m: InboundMessage, id: string, path: string): Promise<void> => {
    let file: Record<string, unknown>;
    try {
      file = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    } catch {
      report.senderNotRefreshed.push({ id, reason: 'the file is not valid JSON' });
      return;
    }
    const before = StoredSenderSchema.safeParse(file['sender']);
    if (!before.success) {
      // No sender block yet: the upgrade path builds one from today's facts.
      if ('sender' in file)
        report.senderNotRefreshed.push({ id, reason: 'the stored sender block is invalid' });
      return;
    }
    const after = { ...(await buildSender(m)), address: before.data.address };
    if (senderChanges(before.data, after).length === 0) return;
    writeFileSync(path, `${JSON.stringify({ ...file, sender: after }, null, 2)}\n`);
    report.senderRefreshed.push({ id, before: before.data, after });
  };
  const upgradeExisting = async (m: InboundMessage, id: string, path: string): Promise<void> => {
    const raw = await deps.inbound.getRawBody(m._id);
    if (raw === null) return;
    let existing: Record<string, unknown>;
    try {
      existing = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    } catch {
      report.notUpgraded.push({ id, reason: 'the existing file is not valid JSON: left as it is' });
      return;
    }
    pseud.learn('person', m.from.name);
    pseud.address(m.from.address);
    for (const t of m.to) {
      pseud.learn('person', t.name);
      pseud.address(t.address);
    }
    for (const p of m.triage?.mentions.people ?? []) pseud.learn('person', p);
    for (const o of m.triage?.mentions.organisations ?? []) pseud.learn('organisation', o);
    // What the body would be today, against what the file holds. Applied only with refreshBodies.
    const fresh = pseud.text(raw) || '(empty)';
    const before = typeof existing['body'] === 'string' ? existing['body'] : '';
    const differs = fresh !== before;
    if (differs && !options.refreshBodies) report.bodyChanged.push(id);
    const refresh = differs && options.refreshBodies === true;
    if ('sender' in existing && existing['sourceGmailId'] === m.gmailId && !refresh) {
      report.skippedAlreadyExported++; // already current: nothing to add
      return;
    }
    if (refresh) {
      const problem = redactionProblem(m, raw);
      if (problem !== null) {
        report.notUpgraded.push({
          id,
          reason: `body not refreshed, ${problem}: file left as it is`,
        });
        return;
      }
    }
    // Fail closed here too: the body that ends up in the file is scanned, and an unsafe one is not written.
    const kept = refresh ? fresh : before;
    const { refused: residuals, domains } = scan(kept);
    if (residuals.length > 0) {
      report.refusedResidual.push({ id, residuals });
      report.notUpgraded.push({
        id,
        reason: refresh
          ? 'the refreshed body still holds contact data: file left as it is'
          : 'the existing body still holds contact data: file left as it is',
      });
      return;
    }
    const { id: _id, source, seededBy, sourceGmailId: _g, sender, ...rest } = existing;
    // `rest` keeps `expected` exactly (values AND statuses): a verified label describes the newest message,
    // and a cleaner body (quoted history stripped, padding removed) is still that message.
    const merged = {
      id,
      source,
      seededBy,
      sourceGmailId: m.gmailId,
      sender: sender ?? (await buildSender(m)),
      ...rest,
      ...(refresh ? { body: kept } : {}),
    };
    const ok = GoldenFileSchema.safeParse(merged);
    if (!ok.success) {
      report.notUpgraded.push({
        id,
        reason: 'the upgraded file would not validate: left as it is',
      });
      return;
    }
    writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`);
    if (domains.length > 0) report.domainWarnings.push({ id, domains });
    if (refresh) report.refreshed.push({ id, before: before.length, after: kept.length });
    if (!('sender' in existing)) report.upgraded.push(id);
  };
  let counter = present.highest;
  const refreshOnly = options.refreshBodies === true || options.refreshSender === true;
  // A sender refresh must reach every file, however old its message.
  const window = filter || options.refreshSender ? 100_000 : (options.limit ?? 500);
  for (const m of await deps.inbound.findRecent(window)) {
    if (filter) {
      if (!m.triage || !filter.has(m.triage.intent)) continue;
      report.matched++;
      if (options.limit !== undefined && report.written.length >= options.limit) continue;
    }
    const exportedAs = present.byMessage.get(m.gmailId);
    if (exportedAs) {
      const path = join(options.outDir, `${exportedAs}.json`);
      // A file a human may have corrected: never regenerated. Only the new fields are added to it.
      visited.add(exportedAs);
      if ((await deps.excluded.findByThreadId(m.threadId))?.status === 'excluded') {
        report.skippedExcluded++;
        if (options.refreshSender)
          report.senderNotRefreshed.push({ id: exportedAs, reason: 'its thread is excluded' });
        continue;
      }
      if (options.refreshSender) await refreshSenderOf(m, exportedAs, path);
      await upgradeExisting(m, exportedAs, path);
      continue;
    }
    // A refresh touches the files already in --out and nothing else: no message gets a NEW file in that run.
    if (refreshOnly) {
      report.notExportedRefreshOnly++;
      continue;
    }
    if ((await deps.excluded.findByThreadId(m.threadId))?.status === 'excluded') {
      report.skippedExcluded++;
      continue;
    }
    const raw = await deps.inbound.getRawBody(m._id);
    if (raw === null) continue;
    // Never write a golden file whose body is not a real redacted body: say which message and why.
    const problem = redactionProblem(m, raw);
    if (problem !== null) {
      report.skippedNoRedaction.push({ id: m._id, reason: problem });
      continue;
    }
    pseud.learn('person', m.from.name);
    pseud.address(m.from.address);
    for (const t of m.to) {
      pseud.learn('person', t.name);
      pseud.address(t.address);
    }
    // The model's proposal: the stored triage, or a fresh run on the stored (redacted) text.
    let summary = m.triage;
    let seededBy = summary?.model ?? 'none (triage unavailable)';
    if (!summary) {
      const out = await deps.triager.run(m.bodyRedacted, m.attachments);
      if (out.ok) {
        summary = out.summary;
        seededBy = out.summary.model;
      }
    }
    for (const p of summary?.mentions.people ?? []) pseud.learn('person', p);
    for (const o of summary?.mentions.organisations ?? []) pseud.learn('organisation', o);

    const bodyOut = pseud.text(raw) || '(empty)';
    const mentionsOut = summary
      ? {
          dates: summary.mentions.dates.map((x) => pseud.text(x)),
          people: summary.mentions.people.map((x) => pseud.text(x)),
          organisations: summary.mentions.organisations.map((x) => pseud.text(x)),
        }
      : null;
    // Fail closed: whatever the anonymiser did not recognise but still looks like contact data stops the file.
    const { refused: residuals, domains } = scan(
      [bodyOut, ...(mentionsOut ? Object.values(mentionsOut).flat() : [])].join('\n'),
    );
    if (residuals.length > 0) {
      report.refusedResidual.push({ id: m._id, residuals });
      continue;
    }
    const sender = await buildSender(m);
    const id = `g${String(++counter).padStart(3, '0')}`;
    const file: GoldenFile = {
      id,
      source: 'real',
      seededBy,
      sourceGmailId: m.gmailId,
      sender,
      attachments: m.attachments.map((a, i) => ({
        filename: `attachment-${String(i + 1)}${extOf(a.filename)}`,
        mimeType: a.mimeType,
        sizeBytes: a.sizeBytes,
      })),
      body: bodyOut,
      expected: {
        intent: { value: summary?.intent ?? 'other', status: 'unverified' },
        sentiment_decision: {
          value: summary?.sentiment_decision ?? 'unclear',
          status: 'unverified',
        },
        materials: {
          value: summary?.materials ?? { abstract: false, bio: false, photo: false, slides: false },
          status: 'unverified',
        },
        // With no proposal at all, the safe proposal is "a human should look".
        needs_human: { value: summary?.needs_human ?? true, status: 'unverified' },
        // The code's candidate from the model's answer; with no answer, "the organiser must look".
        action_required: {
          value: summary ? deriveActionRequired(summary) : true,
          status: 'unverified',
        },
      },
      ...(mentionsOut ? { proposedMentions: mentionsOut } : {}),
    };
    try {
      // 'wx': a file that exists is a file a human may have corrected. Never overwritten.
      writeFileSync(join(options.outDir, `${id}.json`), `${JSON.stringify(file, null, 2)}\n`, {
        flag: 'wx',
      });
      report.written.push(id);
      if (domains.length > 0) report.domainWarnings.push({ id, domains });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      report.skippedExisting++;
      counter--;
    }
  }
  if (options.refreshSender && !filter) {
    for (const name of goldenFileNames(options.outDir).sort()) {
      const id = name.slice(0, -'.json'.length);
      if (!visited.has(id))
        report.senderNotRefreshed.push({ id, reason: 'no stored message matches this file' });
    }
  }
  writeFileSync(mappingPath, `${JSON.stringify(pseud.map satisfies ExportMap, null, 2)}\n`, {
    mode: 0o600,
  });
  report.tagged = tagged;
  return report;
}

/** The golden files in a directory: `<id>.json`, not the dot-files (the mapping lives there by default). */
const goldenFileNames = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.')) : [];

/**
 * Which message each file in --out was exported from, and the highest `gNNN` in use (new files continue after it,
 * so an id is never handed to a second message while its file is there). A file that cannot be read is skipped:
 * it names no message.
 */
function filesByMessage(dir: string): { byMessage: Map<string, string>; highest: number } {
  const byMessage = new Map<string, string>();
  let highest = 0;
  for (const name of goldenFileNames(dir)) {
    const id = name.slice(0, -'.json'.length);
    const n = /^g(\d+)$/.exec(id)?.[1];
    if (n !== undefined) highest = Math.max(highest, Number(n));
    try {
      const g = (JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, unknown>)[
        'sourceGmailId'
      ];
      if (typeof g === 'string' && g !== '') byMessage.set(g, id);
    } catch {
      // not JSON: names no message
    }
  }
  return { byMessage, highest };
}

/**
 * One-off migration: a file the old `exported` record names, still present and not yet carrying its message id,
 * gets `sourceGmailId` added. Nothing else in it changes (labels, statuses and body stay exactly as they are).
 * Entries whose file is gone are dropped with the record: that message can be exported again.
 */
function tagLegacyFiles(dir: string, legacy: Record<string, string>): string[] {
  const tagged: string[] = [];
  for (const [gmailId, id] of Object.entries(legacy)) {
    const path = join(dir, `${id}.json`);
    if (!existsSync(path)) continue;
    let file: Record<string, unknown>;
    try {
      file = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof file['sourceGmailId'] === 'string') continue;
    const { id: fid, source, seededBy, ...rest } = file;
    writeFileSync(
      path,
      `${JSON.stringify({ id: fid, source, seededBy, sourceGmailId: gmailId, ...rest }, null, 2)}\n`,
    );
    tagged.push(id);
  }
  return tagged;
}

export interface MigrateReport {
  migrated: string[];
  alreadyCurrent: string[];
  unreadable: string[];
}

/**
 * One-off: golden files labelled before `action_required` existed were labelled with `needs_human` meaning "the
 * organiser must act". That label becomes `action_required`, value AND status exactly as they were, and
 * `needs_human` (now the model's safety flag) is added as `false`, verified, for the human to review and set the
 * few that are true. Idempotent: a file that already has `action_required` is left as it is. Nothing else changes.
 */
export function migrateGoldenActionRequired(dir: string): MigrateReport {
  const report: MigrateReport = { migrated: [], alreadyCurrent: [], unreadable: [] };
  for (const name of goldenFileNames(dir).sort()) {
    const path = join(dir, name);
    let file: { expected?: Record<string, unknown> } & Record<string, unknown>;
    try {
      file = JSON.parse(readFileSync(path, 'utf8')) as typeof file;
    } catch {
      report.unreadable.push(name);
      continue;
    }
    const e = file.expected;
    if (!e || typeof e !== 'object' || !('needs_human' in e)) {
      report.unreadable.push(name);
      continue;
    }
    if ('action_required' in e) {
      report.alreadyCurrent.push(name);
      continue;
    }
    const { needs_human: wasActionRequired, ...rest } = e;
    file.expected = {
      ...rest,
      needs_human: { value: false, status: 'verified' },
      action_required: wasActionRequired,
    };
    writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
    report.migrated.push(name);
  }
  return report;
}
