import { isStringifiedNothing } from '../domain/inbox.schema.js';
import type {
  GmailAttachmentInfo,
  GmailFullMessage,
  GmailHeaders,
  GmailMetadata,
  GmailStructure,
} from './gmail.transport.js';

/**
 * M11: what a message IS, decided once for both transports. An adapter (imap.client.ts, gmail-api.client.ts) fetches
 * and undoes its protocol's encodings; it hands over a {@link RawMessage} and every judgement is made here: which
 * text part is the body, how HTML becomes text, what counts as an attachment, whether there is a calendar part.
 */

export interface RawAddress {
  name?: string | undefined;
  address?: string | undefined;
}

export interface RawHeaders {
  from?: RawAddress[] | undefined;
  to?: RawAddress[] | undefined;
  cc?: RawAddress[] | undefined;
  replyTo?: RawAddress[] | undefined;
  subject?: string | undefined;
  date?: Date | string | undefined;
  messageId?: string | undefined;
  inReplyTo?: string | undefined;
  references?: string | undefined;
  listUnsubscribe?: string | undefined;
}

/** One MIME part as the protocol describes it. `part` is the adapter's own handle for reading it. */
export interface RawPart {
  type?: string | undefined;
  part?: string | undefined;
  size?: number | undefined;
  disposition?: string | undefined;
  filename?: string | undefined;
  children?: RawPart[] | undefined;
}

export interface RawMessage {
  id: string;
  threadId: string;
  labels: string[];
  receivedAt: Date | string | undefined;
  headers: RawHeaders;
  root?: RawPart | undefined;
}

/** An address list as the header text the rest of the code parses. */
function formatAddresses(list: RawAddress[] | undefined): string | undefined {
  const parts = (list ?? []).flatMap((a) => {
    if (!a.address) return [];
    const name = a.name?.replace(/["\\<>]/g, '').trim();
    return [name ? `"${name}" <${a.address}>` : a.address];
  });
  return parts.length > 0 ? parts.join(', ') : undefined;
}

const isoOf = (d: Date | string | undefined): string => {
  const t = d === undefined ? Number.NaN : new Date(d).getTime();
  return new Date(Number.isFinite(t) ? t : 0).toISOString();
};

/** Bounded: only its presence is used, and nothing about a message should grow without limit. */
const boundedHeader = (v: string | undefined): string | undefined => v?.slice(0, 1000);

function envelopeHeaders(h: RawHeaders): GmailHeaders {
  const out: GmailHeaders = {};
  const from = formatAddresses(h.from);
  const to = formatAddresses(h.to);
  const cc = formatAddresses(h.cc);
  const replyTo = formatAddresses(h.replyTo);
  if (from) out.from = from;
  if (to) out.to = to;
  if (cc) out.cc = cc;
  if (replyTo) out.replyTo = replyTo;
  if (h.subject) out.subject = h.subject;
  if (h.date) out.date = isoOf(h.date);
  if (h.messageId) out.messageId = h.messageId;
  if (h.inReplyTo) out.inReplyTo = h.inReplyTo;
  return out;
}

interface Walked {
  textParts: { node: RawPart; type: 'plain' | 'html' }[];
  attachments: GmailAttachmentInfo[];
  /** A `text/calendar` or `application/ics` part exists (named or not): never downloaded. */
  hasCalendarPart: boolean;
}

/** Text parts are listed to be read, attachments are LISTED and never opened. */
function walk(node: RawPart | undefined, acc: Walked): Walked {
  if (!node) return acc;
  const type = (node.type ?? '').toLowerCase();
  if (node.children && node.children.length > 0) {
    for (const c of node.children) walk(c, acc);
    return acc;
  }
  const filename = node.filename;
  if (type === 'text/calendar' || type === 'application/ics' || /\.ics$/i.test(filename ?? '')) {
    acc.hasCalendarPart = true;
  }
  if (node.disposition?.toLowerCase() === 'attachment' || (filename && !type.startsWith('text/'))) {
    acc.attachments.push({
      filename: filename ?? 'unnamed',
      mimeType: type || 'application/octet-stream',
      sizeBytes: node.size ?? 0,
    });
  } else if (type === 'text/plain' || type === 'text/html') {
    acc.textParts.push({ node, type: type === 'text/plain' ? 'plain' : 'html' });
  }
  return acc;
}

const walked = (root: RawPart | undefined): Walked =>
  walk(root, { textParts: [], attachments: [], hasCalendarPart: false });

const stripHtml = (html: string): string =>
  html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');

/** A decoded body is capped so one enormous message cannot become an enormous document. */
const MAX_BODY_CHARS = 1_000_000;

/**
 * A part is usable when it says something: a blank part, or one whose whole text is the string "undefined" or
 * "null" (a template that printed a missing value), is not.
 */
const usable = (t: string): boolean => t.trim() !== '' && !isStringifiedNothing(t);

/** The envelope: headers, labels, the received time. No body, and nowhere to put one. */
export function toMetadata(raw: RawMessage): GmailMetadata {
  return {
    id: raw.id,
    threadId: raw.threadId,
    labelIds: [...new Set(raw.labels)],
    receivedAt: isoOf(raw.receivedAt),
    headers: envelopeHeaders(raw.headers),
  };
}

export function toStructure(raw: RawMessage): GmailStructure {
  const listUnsubscribe = boundedHeader(raw.headers.listUnsubscribe);
  return {
    id: raw.id,
    hasCalendarPart: walked(raw.root).hasCalendarPart,
    ...(listUnsubscribe ? { listUnsubscribe } : {}),
  };
}

/**
 * The whole message. `readText` is the adapter's: one text part, decoded. With no usable text/plain, the text/html
 * part is converted instead; with nothing usable at all the body is '' and `onEmpty` is told.
 */
export async function toFullMessage(
  raw: RawMessage,
  readText: (part: RawPart) => Promise<string>,
  onEmpty: () => void,
): Promise<GmailFullMessage> {
  const w = walked(raw.root);
  const plain: string[] = [];
  const html: string[] = [];
  for (const p of w.textParts) (p.type === 'plain' ? plain : html).push(await readText(p.node));
  const usablePlain = plain.filter(usable);
  let text =
    usablePlain.length > 0 ? usablePlain.join('\n') : stripHtml(html.filter(usable).join('\n'));
  if (!usable(text)) {
    text = '';
    onEmpty();
  }
  const meta = toMetadata(raw);
  const listUnsubscribe = boundedHeader(raw.headers.listUnsubscribe);
  return {
    ...meta,
    headers: {
      ...meta.headers,
      ...(raw.headers.references ? { references: raw.headers.references } : {}),
      ...(listUnsubscribe ? { listUnsubscribe } : {}),
    },
    hasCalendarPart: w.hasCalendarPart,
    bodyText:
      text.length > MAX_BODY_CHARS
        ? `${text.slice(0, MAX_BODY_CHARS)}\n[... body truncated]`
        : text,
    attachments: w.attachments,
  };
}
