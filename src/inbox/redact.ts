import { findBankDetails } from '../privacy/bank-details.js';

/**
 * Deterministic redaction, in code, before a body reaches a prompt (spec 2). Hygiene, not a guarantee:
 * the sensitive part of a message is often its substance, which cannot be stripped and still
 * classified. The guarantee is the mailbox scope (spec 1): the organiser chooses what the system sees.
 *
 * What is removed, in this order:
 *  1. quoted history: everything from the first standard reply marker down ("On <date>, <name> wrote:",
 *     "-----Original Message-----", an Outlook From:/Sent: header block, the Portuguese, French and
 *     Spanish equivalents), plus any line starting with `>`;
 *  2. the signature: everything after a line that is exactly `-- `;
 *  3. URL query strings and fragments (scheme, host and path stay), then email addresses, phone numbers and
 *     postal addresses (heuristics, listed below);
 *  4. the result is bounded to `maxChars`, cut from the END with a marker.
 *
 * Heuristics are documented, not clever: a phone number is 9 to 15 digits that is not date-shaped; a
 * postal line has a postcode (Portuguese NNNN-NNN, UK) or starts with a street word and has a digit.
 * Whatever they miss is still bounded by the scope; whatever they over-strip only costs a little context.
 */

export const TRUNCATION_MARKER = '\n[... truncated]';

/** A dashed line naming the original or forwarded message, in the languages mail here arrives in. */
const REPLY_MARKERS: readonly RegExp[] = [
  /^-{2,}\s*(Original Message|Mensagem original|Mensaje original|Message d'origine|Original-Nachricht|Messaggio originale|Oorspronkelijk bericht)\s*-{2,}\s*$/i,
  /^-{2,}\s*(Forwarded message|Mensagem encaminhada|Mensaje reenviado|Message transf[eé]r[eé]|Weitergeleitete Nachricht|Messaggio inoltrato)\s*-{2,}\s*$/i,
  /^_{10,}\s*$/, // the rule above an Outlook header block
];

const VERBS = 'wrote|escreveu|a écrit|escribió|schrieb|schreef|ha scritto';
const OPENERS = 'On|Em|No dia|Le|El|Am|Op|Il';
/**
 * "On ... wrote:" and its translations, on one line. The colon is REQUIRED: without it an ordinary
 * sentence that happens to end in "escreveu" would cut a message in half.
 * "No dia ... escreveu:" is, I believe, what European-Portuguese Gmail writes; unverified against a real mailbox.
 */
const WROTE_LINE = new RegExp(`^(${OPENERS})\\b.{3,300}\\b(${VERBS})\\s*:\\s*$`, 'i');
/** German and Dutch put the verb BEFORE the name: "Am 19.10. um 10:00 schrieb Ana <a@x>:". */
const WROTE_VERB_FIRST = /^(Am|Op)\b.{3,200}\b(schrieb|schreef)\b.{1,200}:\s*$/i;
/** The same, when the client wrapped it so that only the second line ends in "wrote:". */
const WROTE_TAIL = new RegExp(`^.{0,200}\\b(${VERBS})\\s*:\\s*$`, 'i');
const OPENER_START = new RegExp(`^(${OPENERS})\\b`, 'i');
/** An Outlook-style header block: a From-line followed by a Sent/To/Subject line (bold markers ignored). */
const HEADER_BLOCK = /^(From|De|Von|Da|Van):\s.+$/i;
const HEADER_FOLLOW =
  /^(Sent|Date|Enviado|Data|To|Para|Subject|Assunto|An|Betreff|Gesendet|Datum|Inviato|Oggetto|Aan|Onderwerp|Verzonden):\s/i;

/** Non-breaking spaces and markdown emphasis are noise for matching a marker. */
const plain = (line: string): string =>
  line
    .replace(/\u00a0/g, ' ')
    .replace(/[*_]{1,3}/g, '')
    .trim();

export function stripQuotedHistory(text: string): string {
  const lines = text.split('\n');
  let cut = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = plain(lines[i] ?? '');
    const next = plain(lines[i + 1] ?? '');
    const marker =
      REPLY_MARKERS.some((re) => re.test(line)) ||
      WROTE_LINE.test(line) ||
      WROTE_VERB_FIRST.test(line) ||
      (OPENER_START.test(line) && WROTE_TAIL.test(next)) ||
      (HEADER_BLOCK.test(line) && HEADER_FOLLOW.test(next));
    if (marker) {
      cut = i;
      break;
    }
  }
  return lines
    .slice(0, cut)
    .filter((l) => !l.trimStart().startsWith('>'))
    .join('\n');
}

/** Everything after a line that is exactly `-- ` (the standard signature separator). */
export function stripSignature(text: string): string {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l === '-- ' || l === '--');
  return at === -1 ? text : lines.slice(0, at).join('\n');
}

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const PHONE = /(?:\+|00)?\d[\d\s().-]{7,}\d/g;
const DATE_SHAPED = /^(\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{2,4})$/;

function isPhone(candidate: string): boolean {
  const digits = candidate.replace(/\D/g, '');
  return digits.length >= 9 && digits.length <= 15 && !DATE_SHAPED.test(candidate.trim());
}

const POSTCODE = /\b\d{4}-\d{3}\b|\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/;
const STREET_WORD =
  /^\s*(?:\d+[,\s]+)?(?:Rua|Av\.?|Avenida|Travessa|Pra[cç]a|Largo|Estrada|Street|St\.|Road|Rd\.|Avenue|Ave\.|Lane|Ln\.|Boulevard|Blvd\.?|Calle|Rue)\b/i;

/**
 * A URL as far as the next whitespace, wider than residual.ts's URL_RE on purpose: a body stored by an older
 * redaction can hold `[phone]` INSIDE a query (`trk=...[phone]_...&trkEmail=...`), and a URL that stopped at `]`
 * would leave the rest of that query behind.
 */
const URL_TOKEN = /https?:\/\/[^\s<>"]+/gi;

/**
 * Query strings carry tokens, tracking ids and addresses (Google Calendar links put the recipient, encoded, in
 * `tok=` and `mark_sender_as_known=`; `eid=` names the event). Nothing in a query or a fragment is needed to see
 * what a message is about, so both are removed: scheme, host and path stay. The ONE implementation: the triage
 * redaction, the golden-set masking and the anonymiser all call this.
 */
export function stripUrlQueries(text: string): string {
  return text.replace(URL_TOKEN, (url) => {
    // `&` too: a body stored by an older redaction can have lost the `?` (`.../posts/[phone]&utm_term=reply`).
    const cut = url.search(/[?#&]/);
    if (cut === -1) return url;
    // What closed the URL in the text (a bracket, a quote, a full stop) stays; the query does not.
    const closer = /[)\]>'".,;:!]*$/.exec(url.slice(cut))?.[0] ?? '';
    return url.slice(0, cut) + closer;
  });
}

const isPostalLine = (line: string): boolean =>
  POSTCODE.test(line) || (STREET_WORD.test(line) && /\d/.test(line));

function redactLine(line: string): string {
  if (isPostalLine(line)) return '[address]';
  return stripUrlQueries(line)
    .replace(EMAIL, '[email]')
    .replace(PHONE, (m) => (isPhone(m) ? '[phone]' : m));
}

/**
 * Strips URL queries and masks emails, phone numbers and postal-address lines WITHOUT stripping quoted history
 * or the signature. The golden set stores bodies this way, so the eval still exercises the real redaction.
 * Idempotent: the triager applies it again to every stored `bodyRedacted` (src/inbox/triage.ts), so a body
 * stored before a rule was added here is held to that rule before it reaches a provider.
 */
export function maskPersonalData(text: string): string {
  return text.replace(/\r\n?/g, '\n').split('\n').map(redactLine).join('\n');
}

export function redactForTriage(body: string, maxChars: number): string {
  if (!Number.isInteger(maxChars) || maxChars <= TRUNCATION_MARKER.length) {
    throw new RangeError('maxChars must be an integer larger than the truncation marker');
  }
  let text = body.replace(/\r\n?/g, '\n');
  text = stripQuotedHistory(text);
  text = stripSignature(text);
  text = text.split('\n').map(redactLine).join('\n');
  text = text
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.length <= maxChars
    ? text
    : text.slice(0, maxChars - TRUNCATION_MARKER.length).trimEnd() + TRUNCATION_MARKER;
}

/**
 * M9: the postal addresses `redactForTriage` masks, read IN CODE from the same text (quoted history and signature
 * already cut), before any model sees it: the same answer as for emails and phones in a note. Consecutive address
 * lines are one address ("Rua X 12" / "1250-009 Lisboa"). An email or a phone number on the same line is removed,
 * not kept. The model goes on receiving `[address]`; the address itself becomes a fact with its message as source.
 */
export function postalAddresses(body: string): string[] {
  let text = body.replace(/\r\n?/g, '\n');
  text = stripQuotedHistory(text);
  text = stripSignature(text);
  const out: string[] = [];
  let current: string[] = [];
  const clean = (line: string): string =>
    stripUrlQueries(line)
      .replace(EMAIL, ' ')
      .replace(PHONE, (m) => (isPhone(m) ? ' ' : m))
      .replace(/\s*[|·•]\s*/g, ', ')
      .replace(/\s+/g, ' ')
      .replace(/(?:,\s*)+$/, '')
      .replace(/^(?:\s*,)+/, '')
      .trim();
  const flush = (): void => {
    const joined = current.filter((l) => l !== '').join(', ');
    // Never kept: anything shaped like a bank detail (an invoice footer is an address line with an IBAN beside it).
    if (
      joined !== '' &&
      joined.length <= 300 &&
      findBankDetails(joined).length === 0 &&
      !out.includes(joined)
    )
      out.push(joined);
    current = [];
  };
  for (const line of text.split('\n')) {
    if (isPostalLine(line)) current.push(clean(line));
    else flush();
  }
  flush();
  return out.slice(0, 10);
}
