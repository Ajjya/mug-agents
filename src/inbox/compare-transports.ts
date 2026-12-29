import type { GmailClient, GmailFullMessage, MessageRef } from './gmail.transport.js';
import { prepareBody } from './normalise.js';

/**
 * M11, `inbox compare-transports`: the same real messages through both adapters, every canonical field compared, then
 * the body split. A difference is ACCEPTED only where its explanation (specs/M11) holds for that message, never by
 * the field's name alone; it is still counted and listed. Anything else fails the check. Values never leave this file,
 * only field names, ids, lengths, positions and seconds: the report is safe to paste.
 */
const RECEIVED_TOLERANCE_S = 2;

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const secondsApart = (a: unknown, b: unknown): number =>
  Math.abs(Date.parse(String(a)) - Date.parse(String(b))) / 1000;
/** Gmail's own labels in the API's spelling: IMAP writes `\Inbox` for INBOX. Your labels are left as they are. */
const labelsOf = (v: unknown): string[] =>
  list(v).map((l) => (String(l).startsWith('\\') ? String(l).slice(1).toUpperCase() : String(l)));

interface Accepted {
  why: string;
  /** `a` is IMAP's value, `b` the API's; `headers` are IMAP's. */
  holds: (a: unknown, b: unknown, headers: GmailFullMessage['headers']) => boolean;
}
const ACCEPTED: Partial<Record<string, Accepted>> = {
  labelIds: {
    why: "Gmail's own labels are spelled differently, and only the API gives UNREAD and CATEGORY_*. Your own labels, SENT and DRAFT must match. Read by nothing after ingestion",
    holds: (a, b) => {
      const [x, y] = [labelsOf(a), labelsOf(b)];
      return (
        x.every((l) => y.includes(l)) &&
        y.every((l) => x.includes(l) || l === 'UNREAD' || l.startsWith('CATEGORY_'))
      );
    },
  },
  'headers.replyTo': {
    why: 'with no Reply-To header IMAP repeats From and the API gives nothing. Drafts then answer From: the same address',
    holds: (a, b, headers) => b === undefined && a === headers.from,
  },
  'headers.inReplyTo': {
    why: 'the message has no In-Reply-To header (asked of IMAP, message by message): IMAP then fills it in from References, the API leaves it out. Stored, and read by nothing',
    holds: (a, b, headers) =>
      b === undefined &&
      typeof a === 'string' &&
      (headers.references ?? '').split(/\s+/).includes(a),
  },
  'headers.listUnsubscribe': {
    why: 'present in both; the IMAP adapter keeps a MIME-encoded header encoded, the API decodes it. The rules read only whether it is there. Present in one alone fails',
    holds: (a, b) =>
      typeof a === 'string' && a.trim() !== '' && typeof b === 'string' && b.trim() !== '',
  },
  'attachments.sizeBytes': {
    why: 'IMAP gives the encoded size, the API the decoded one. Only shown, and nothing is gated on it',
    holds: (a, b) =>
      list(a).length === list(b).length && list(a).every((n, i) => Number(n) >= Number(list(b)[i])),
  },
  bodyText: {
    why: 'only white space differs, before normalisation: the IMAP library drops spaces at line ends. The split bodies are compared separately and must be identical',
    holds: (a, b) => String(a).replace(/\s+/g, '') === String(b).replace(/\s+/g, ''),
  },
  receivedAt: {
    why: `within ${String(RECEIVED_TOLERANCE_S)} s: IMAP's INTERNALDATE against the Received header Google writes. Further apart fails`,
    holds: (a, b) => secondsApart(a, b) <= RECEIVED_TOLERANCE_S,
  },
};

export interface FieldDifference {
  field: string;
  note: string;
  /** The field's explanation (ACCEPTED) holds for this message. */
  accepted: boolean;
}

const show = (v: unknown): string => {
  if (v === undefined) return 'absent';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  if (typeof v === 'string') return `${String(v.length)} chars`;
  if (Array.isArray(v)) return `${String(v.length)} item(s)`;
  return 'object';
};

function note(field: string, a: unknown, b: unknown): string {
  if (field === 'receivedAt') return `${String(secondsApart(a, b))} s apart`;
  if (typeof a !== 'string' || typeof b !== 'string') return `${show(a)} / ${show(b)}`;
  let at = 0;
  while (at < a.length && a[at] === b[at]) at++;
  const spaces = a.replace(/\s+/g, '') === b.replace(/\s+/g, '') ? ', whitespace only' : '';
  return `${show(a)} / ${show(b)}, first at ${String(at)}${spaces}`;
}

/** Every field of a canonical message, flattened, plus what the split makes of its body. Labels have no order. */
function fieldsOf(m: GmailFullMessage, maxChars: number): Map<string, unknown> {
  const { headers, attachments, labelIds, ...rest } = m;
  const out = new Map<string, unknown>(Object.entries(rest));
  out.set('labelIds', [...labelIds].sort());
  for (const [k, v] of Object.entries(headers)) out.set(`headers.${k}`, v);
  out.set('attachments.length', attachments.length);
  for (const k of ['filename', 'mimeType', 'sizeBytes'] as const)
    out.set(
      `attachments.${k}`,
      attachments.map((a) => a[k]),
    );
  const body = prepareBody(m.bodyText, maxChars);
  for (const k of ['text', 'full', 'truncated', 'quotedChars'] as const)
    out.set(`split.${k}`, body[k]);
  return out;
}

export function compareMessages(
  a: GmailFullMessage,
  b: GmailFullMessage,
  maxChars: number,
): { fields: string[]; differences: FieldDifference[] } {
  const x = fieldsOf(a, maxChars);
  const y = fieldsOf(b, maxChars);
  const fields = [...new Set([...x.keys(), ...y.keys()])];
  return {
    fields,
    differences: fields.flatMap((field) =>
      JSON.stringify(x.get(field)) === JSON.stringify(y.get(field))
        ? []
        : [
            {
              field,
              note: note(field, x.get(field), y.get(field)),
              accepted: ACCEPTED[field]?.holds(x.get(field), y.get(field), a.headers) ?? false,
            },
          ],
    ),
  };
}

interface Difference {
  id: string;
  note: string;
}

export interface ComparisonReport {
  listed: { a: number; b: number; both: number; onlyA: string[]; onlyB: string[] };
  compared: number;
  skippedSent: number;
  skippedExcluded: number;
  /** Per canonical field: how many messages agree, those whose difference is accepted, and those where it is not. */
  fields: Map<string, { same: number; accepted: Difference[]; differ: Difference[] }>;
  /** The largest gap between the two received times, in seconds. */
  worstReceivedGap: number;
  /** Received messages whose API time did not come from Google's own header, and what was used instead. */
  notGooglesTime: { id: string; used: string }[];
}

export async function compareTransports(
  a: GmailClient,
  b: GmailClient,
  options: {
    label: string;
    limit: number;
    maxChars: number;
    isExcluded: (threadId: string) => Promise<boolean>;
    /** Whether the message itself carries this header, asked of `a`'s server and not of its parsed envelope. */
    hasHeader: (ref: MessageRef, name: string) => Promise<boolean>;
    /** What `b` warned about while it was read (RECEIVED_FALLBACK): message id to the time it used. */
    receivedFallback: ReadonlyMap<string, string>;
  },
): Promise<ComparisonReport> {
  const refsOf = async (c: GmailClient): Promise<Map<string, MessageRef>> => {
    const folder = await c.resolveLabelId(options.label);
    if (folder === null) throw new Error(`the label "${options.label}" does not exist`);
    const page = await c.listMessageRefs({ labelId: folder, limit: 100_000 });
    return new Map(page.refs.map((r) => [r.id, r]));
  };
  const [inA, inB] = await Promise.all([refsOf(a), refsOf(b)]);
  const both = [...inA.keys()].filter((id) => inB.has(id));
  const report: ComparisonReport = {
    listed: {
      a: inA.size,
      b: inB.size,
      both: both.length,
      onlyA: [...inA.keys()].filter((id) => !inB.has(id)),
      onlyB: [...inB.keys()].filter((id) => !inA.has(id)),
    },
    compared: 0,
    skippedSent: 0,
    skippedExcluded: 0,
    fields: new Map(),
    worstReceivedGap: 0,
    notGooglesTime: [],
  };
  for (const id of both.sort((p, q) => (BigInt(p) < BigInt(q) ? 1 : -1))) {
    if (report.compared >= options.limit) break;
    const refA = inA.get(id);
    const refB = inB.get(id);
    if (!refA || !refB) continue;
    if (await options.isExcluded(refA.threadId)) {
      report.skippedExcluded++;
      continue;
    }
    // Our own sent mail is never read, here as in a poll.
    if ((await a.getMetadata(refA)).labelIds.some((l) => l === 'SENT' || l === 'DRAFT')) {
      report.skippedSent++;
      continue;
    }
    const [full, other] = await Promise.all([a.getFull(refA), b.getFull(refB)]);
    const r = compareMessages(full, other, options.maxChars);
    report.compared++;
    const used = options.receivedFallback.get(id);
    if (used !== undefined) report.notGooglesTime.push({ id, used });
    report.worstReceivedGap = Math.max(
      report.worstReceivedGap,
      secondsApart(full.receivedAt, other.receivedAt),
    );
    for (const field of r.fields) {
      const row = report.fields.get(field) ?? { same: 0, accepted: [], differ: [] };
      const d = r.differences.find((x) => x.field === field);
      // The References explanation is not enough: a header the API adapter lost would look the same.
      const accepted =
        d?.accepted === true &&
        (field !== 'headers.inReplyTo' || !(await options.hasHeader(refA, 'in-reply-to')));
      if (d) (accepted ? row.accepted : row.differ).push({ id, note: d.note });
      else row.same++;
      report.fields.set(field, row);
    }
  }
  return report;
}

export const comparisonFailed = (r: ComparisonReport): boolean =>
  r.compared === 0 ||
  r.listed.onlyA.length + r.listed.onlyB.length > 0 ||
  r.notGooglesTime.length > 0 ||
  [...r.fields.values()].some((f) => f.differ.length > 0);

export function formatComparison(r: ComparisonReport, a: string, b: string): string[] {
  const few = <T>(all: readonly T[], line: (t: T) => string): string[] => [
    ...all.slice(0, 5).map(line),
    ...(all.length > 5 ? [`    ... and ${String(all.length - 5)} more`] : []),
  ];
  const rows = [...r.fields].sort(([p], [q]) => p.localeCompare(q));
  const out = [
    `Listed: ${a} ${String(r.listed.a)}, ${b} ${String(r.listed.b)}, both ${String(r.listed.both)}.`,
    ...few(r.listed.onlyA, (id) => `  only ${a}: ${id}`),
    ...few(r.listed.onlyB, (id) => `  only ${b}: ${id}`),
    `Compared ${String(r.compared)} message(s), newest first; skipped ${String(r.skippedSent)} sent by you, ${String(r.skippedExcluded)} in excluded threads.`,
    `Identical: ${
      rows
        .filter(([, f]) => f.differ.length + f.accepted.length === 0)
        .map(([k]) => k)
        .join(', ') || '(none)'
    }.`,
  ];
  const total = (f: { same: number; accepted: unknown[]; differ: unknown[] }): string =>
    String(f.same + f.accepted.length + f.differ.length);
  out.push('ACCEPTED, so not covered by a passing check:');
  for (const [field, { why }] of Object.entries(ACCEPTED as Record<string, Accepted>)) {
    const f = r.fields.get(field);
    if (f) out.push(`  ${field} in ${String(f.accepted.length)} of ${total(f)}: ${why}.`);
  }
  out.push(
    `Largest gap between received times: ${String(r.worstReceivedGap)} s.`,
    `Received mail WITHOUT Google's own Received header (mx.google.com), so timed by something else: ${String(r.notGooglesTime.length)}.`,
    ...r.notGooglesTime.map((m) => `    ${m.id}: used ${m.used}`), // every one, never cut short
  );
  for (const [field, f] of rows.filter(([, x]) => x.differ.length > 0)) {
    out.push(
      `DIFFERS: ${field} in ${String(f.differ.length)} of ${total(f)} (${a} / ${b}):`,
      ...few(f.differ, (d) => `    ${d.id}: ${d.note}`),
    );
  }
  out.push(
    comparisonFailed(r)
      ? 'FAILED: a difference nobody has explained, a received time that is not from Google, or nothing compared.'
      : 'OK: every other field and the body split are identical.',
  );
  return out;
}
