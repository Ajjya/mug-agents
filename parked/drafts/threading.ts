import type { MessageKind } from '../../src/domain/message.schema.js';
import { isMessageId, type MailAddress } from './mime.js';

/**
 * Threading, pure. Two cases:
 *
 *  - a REPLY to an inbound message we hold: `In-Reply-To` its Message-ID, `References` its chain plus its
 *    Message-ID, `Re: <its subject>` (never `Re: Re:`), to its Reply-To when present, otherwise its From;
 *  - a message of OUR OWN (a first chase, a thank-you): none of those headers, the Speakers agent's subject,
 *    to the speaker's address.
 *
 * Gmail threads on References and the subject. X-GM-THRID cannot be set on APPEND, so it is not tried.
 */

/** What threading reads of a stored inbound message (inbound_messages): its headers, not its text. */
export interface ReplySource {
  _id: string;
  rfcMessageId?: string | undefined;
  references?: readonly string[] | undefined;
  subject: string;
  from: MailAddress;
  replyTo?: readonly MailAddress[] | undefined;
  receivedAt: string;
  linkedSpeakerId?: string | undefined;
  linkedEventId?: string | undefined;
}

export interface ThreadHeaders {
  to: MailAddress[];
  subject: string;
  inReplyTo?: string;
  references?: string[];
}

/** `Re:` (any case, `Re[2]:`, and the `RE :` some clients write) already there: not doubled. */
const REPLY_PREFIX = /^\s*re\s*(?:\[\d+\])?\s*:/i;

export function replySubject(original: string): string {
  const s = original.trim();
  if (s === '') return 'Re:';
  return REPLY_PREFIX.test(s) ? s : `Re: ${s}`;
}

/**
 * The chain the reply must extend: the original's References, then its own Message-ID, without repeats.
 *
 * An entry of the ORIGINAL's References that is not `<left@right>` is dropped, here and deliberately: those ids
 * were written by the sender's mail client, some clients write junk, and References is a hint for threading
 * (RFC 5322 3.6.4) whose remaining entries still thread the reply. Refusing would leave a speaker unanswerable
 * because of their client. The original's own Message-ID is different: it is what In-Reply-To names, the one id
 * the reply is an answer to, so a malformed one is not dropped but refused (replyHeaders, then buildMime).
 */
export function replyReferences(
  source: Pick<ReplySource, 'references' | 'rfcMessageId'>,
): string[] {
  const inherited = (source.references ?? []).map((r) => r.trim()).filter(isMessageId);
  const own = source.rfcMessageId?.trim();
  return [...new Set([...inherited, ...(own ? [own] : [])])];
}

export function replyHeaders(source: ReplySource): ThreadHeaders {
  if (!source.rfcMessageId) {
    throw new Error(`inbound message ${source._id} has no Message-ID: it cannot be replied to`);
  }
  if (!isMessageId(source.rfcMessageId.trim())) {
    throw new Error(
      `inbound message ${source._id} has a malformed Message-ID: it cannot be replied to`,
    );
  }
  const replyTo = (source.replyTo ?? []).filter((a) => a.address);
  return {
    to: replyTo.length > 0 ? replyTo.map((a) => ({ ...a })) : [{ ...source.from }],
    subject: replySubject(source.subject),
    inReplyTo: source.rfcMessageId,
    references: replyReferences(source),
  };
}

export function standaloneHeaders(to: MailAddress, subject: string): ThreadHeaders {
  return { to: [{ ...to }], subject };
}

/**
 * Which inbound message a draft answers, if any. A thank-you answers nothing (it opens its own thread).
 * Anything else answers the LATEST message from that speaker, linked to that event, that arrived before
 * the draft was written and has a Message-ID: the conversation the draft is the next turn of. With none,
 * the draft is a message of our own.
 */
export function pickReplySource(
  draft: { kind: MessageKind; speakerId: string; eventId: string; createdAt: string },
  candidates: readonly ReplySource[],
): ReplySource | undefined {
  if (draft.kind === 'thank_you') return undefined;
  const same = (a: string | undefined, b: string): boolean => a?.toLowerCase() === b.toLowerCase();
  return candidates
    .filter(
      (c) =>
        c.rfcMessageId !== undefined &&
        same(c.linkedSpeakerId, draft.speakerId) &&
        same(c.linkedEventId, draft.eventId) &&
        c.receivedAt <= draft.createdAt,
    )
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))
    .at(-1);
}

/**
 * The original beneath the reply, as mail clients quote it: an attribution line, then every line prefixed
 * with `> `. `timeZone` is the one event times are written in (EVENT_TIME_ZONE).
 */
export function quoteOriginal(
  source: Pick<ReplySource, 'from' | 'receivedAt'>,
  text: string,
  timeZone: string,
): string {
  const when = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(source.receivedAt));
  const who = source.from.name?.trim()
    ? `${source.from.name.trim()} <${source.from.address}>`
    : source.from.address;
  const quoted = text
    .replace(/\r\n|\r/g, '\n')
    .replace(/\n+$/, '')
    .split('\n')
    .map((l) => (l === '' ? '>' : `> ${l}`))
    .join('\n');
  return `On ${when}, ${who} wrote:\n${quoted}`;
}
