/**
 * The RFC 5322 message a Gmail draft is made from. Pure, and UTF-8 end to end:
 *
 *  - a header value that is not plain printable ASCII becomes RFC 2047 encoded-words (`=?UTF-8?B?...?=`),
 *    split on character boundaries so no word carries half of a multi-byte character;
 *  - the body is quoted-printable (readable in `drafts show`), never raw 8-bit;
 *  - every line ends in CRLF and no header line is longer than 78 characters.
 *
 * Nothing here decides WHAT is written: the subject and body are the Speakers agent's, verbatim.
 */

export interface MailAddress {
  name?: string | undefined;
  address: string;
}

export interface OutgoingMessage {
  from: MailAddress;
  to: readonly MailAddress[];
  subject: string;
  /** The generated `<left@right>`. */
  messageId: string;
  date: Date;
  /** The reply case only. */
  inReplyTo?: string | undefined;
  /** The reply case only: the whole chain, oldest first, each `<...>`. */
  references?: readonly string[] | undefined;
  /** Plain text; any line ending. */
  body: string;
}

const CRLF = '\r\n';
const MAX_LINE = 78;
/**
 * Bytes of UTF-8 per encoded-word: 39 bytes is 52 base64 characters, a word of 64 with its frame, so even
 * the first word after `Subject: ` keeps the line within 78. (A Message-ID is never split: a very long one
 * from another client may make its line longer, which RFC 5322 allows up to 998.)
 */
const WORD_BYTES = 39;

const isPlainAscii = (s: string): boolean => /^[\x20-\x7e]*$/.test(s);

/** RFC 2047 encoded-words, B encoding, split between characters (never inside one). */
export function encodeWords(text: string): string[] {
  const words: string[] = [];
  let chunk = '';
  for (const ch of text) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > WORD_BYTES) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk !== '' || words.length === 0) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`);
}

/**
 * Folds `name: value` at whitespace so no line exceeds 78 characters. `tokens` are the pieces that may not
 * be split (encoded-words, message ids, words of an ASCII value), joined by single spaces.
 */
function foldHeader(name: string, tokens: readonly string[]): string {
  const lines: string[] = [];
  let line = `${name}:`;
  for (const t of tokens) {
    if (line.length + 1 + t.length > MAX_LINE && line.trim() !== `${name}:`) {
      lines.push(line);
      line = ` ${t}`;
    } else {
      line += ` ${t}`;
    }
  }
  lines.push(line);
  return lines.join(CRLF);
}

/** An unstructured header value (Subject): plain ASCII as is, anything else as encoded-words. */
export function unstructuredHeader(name: string, value: string): string {
  const oneLine = value.replace(/[\r\n]+/g, ' ');
  // Folding at a space and unfolding give back single spaces only, so a value whose whitespace is anything
  // else (a double space, a tab, a leading or trailing space: real subjects have them) is encoded instead,
  // which keeps it exact.
  const singleSpaced = /^\S+(?: \S+)*$/.test(oneLine);
  if (isPlainAscii(oneLine) && singleSpaced) return foldHeader(name, oneLine.split(' '));
  return foldHeader(name, encodeWords(oneLine));
}

const ADDRESS_RE = /^[^\s<>@",;]+@[^\s<>@",;]+$/;

/** One mailbox: `"Name" <address>`, or `=?UTF-8?B?...?= <address>` for a non-ASCII name. */
export function formatAddress(a: MailAddress): string[] {
  if (!ADDRESS_RE.test(a.address)) throw new Error('not a usable email address');
  const name = a.name?.replace(/[\r\n]+/g, ' ').trim();
  if (!name) return [a.address];
  if (isPlainAscii(name)) {
    const quoted = `"${name.replace(/["\\]/g, '\\$&')}"`;
    return [...quoted.split(' '), `<${a.address}>`];
  }
  return [...encodeWords(name), `<${a.address}>`];
}

function addressHeader(name: string, list: readonly MailAddress[]): string {
  if (list.length === 0) throw new Error(`${name}: at least one address is required`);
  const tokens = list.flatMap((a, i) => {
    const t = formatAddress(a);
    if (i < list.length - 1) t[t.length - 1] = `${t[t.length - 1] ?? ''},`;
    return t;
  });
  return foldHeader(name, tokens);
}

const MSG_ID_RE = /^<[^<>\s]+@[^<>\s]+>$/;

/** `<left@right>`: the only shape of Message-ID this module writes. */
export const isMessageId = (id: string): boolean => MSG_ID_RE.test(id);

/** RFC 5322 date-time, in UTC: `Fri, 05 Dec 2026 14:03:09 +0000`. */
export function rfc5322Date(d: Date): string {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${days[d.getUTCDay()] ?? ''}, ${p(d.getUTCDate())} ${months[d.getUTCMonth()] ?? ''} ${String(d.getUTCFullYear())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}

/**
 * Quoted-printable (RFC 2045 6.7) over the UTF-8 bytes of `text`. Line breaks become CRLF; `=`, every byte
 * outside printable ASCII and whitespace before a line end are encoded; lines are soft-broken at 76.
 */
export function encodeQuotedPrintable(text: string): string {
  const lines = text.replace(/\r\n|\r|\n/g, '\n').split('\n');
  return lines
    .map((line) => {
      const bytes = Buffer.from(line, 'utf8');
      const tokens: string[] = [];
      bytes.forEach((b, i) => {
        const last = i === bytes.length - 1;
        const printable = b >= 33 && b <= 126 && b !== 61; // '=' is 61
        const space = (b === 32 || b === 9) && !last;
        tokens.push(
          printable || space
            ? String.fromCharCode(b)
            : `=${b.toString(16).toUpperCase().padStart(2, '0')}`,
        );
      });
      const out: string[] = [];
      let current = '';
      for (const t of tokens) {
        if (current.length + t.length > 75) {
          out.push(`${current}=`);
          current = '';
        }
        current += t;
      }
      out.push(current);
      return out.join(CRLF);
    })
    .join(CRLF);
}

/** The whole message, CRLF line endings, ready for APPEND. Throws on a malformed id or address. */
export function buildMime(m: OutgoingMessage): string {
  if (!MSG_ID_RE.test(m.messageId)) throw new Error('Message-ID must look like <left@right>');
  if (m.inReplyTo !== undefined && !MSG_ID_RE.test(m.inReplyTo)) {
    throw new Error('In-Reply-To must look like <left@right>');
  }
  // One behaviour for every id this module writes: a malformed one THROWS, References included. Dropping it here
  // would hide a bug in whoever built the list; a header we write is either right or not written. Cleaning ids
  // that arrived from other people's mail clients is threading's job (replyReferences), done there on purpose.
  const refs = m.references ?? [];
  const bad = refs.find((r) => !MSG_ID_RE.test(r));
  if (bad !== undefined) throw new Error('every References entry must look like <left@right>');
  const headers = [
    addressHeader('From', [m.from]),
    addressHeader('To', m.to),
    unstructuredHeader('Subject', m.subject),
    `Date: ${rfc5322Date(m.date)}`,
    `Message-ID: ${m.messageId}`,
    ...(m.inReplyTo !== undefined ? [`In-Reply-To: ${m.inReplyTo}`] : []),
    ...(refs.length > 0 ? [foldHeader('References', refs)] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
  ];
  return `${headers.join(CRLF)}${CRLF}${CRLF}${encodeQuotedPrintable(m.body)}${CRLF}`;
}
