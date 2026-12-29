/**
 * Fail closed on PERSONAL data. The anonymiser replaces what it RECOGNISES; everything else passes through. A
 * golden file is therefore only as safe as its recogniser, so after redaction the result is scanned for whatever
 * still looks like personal data: an email address, a phone number, or a real name the system knows. A file with
 * any of those is refused, never written.
 *
 * A surviving DOMAIN is not personal data (a company's public website identifies nobody), so it is a WARNING:
 * the file is written and the host is printed for the human to look at. `--allow-domain` silences a host.
 *
 * What it cannot see: a personal name in a form no list knows. That stays the human's check.
 */

export type ResidualKind = 'email address' | 'phone number' | 'personal name' | 'domain';
export interface Residual {
  kind: ResidualKind;
  /** The text that survived, as found. */
  match: string;
}

/** Personal data: refuses the file. A domain only warns. */
export const refuses = (r: Residual): boolean => r.kind !== 'domain';

/** The fictional values the anonymiser itself produces: they are meant to be there. */
export const FICTIONAL_DOMAIN =
  /(?:^|\.)(?:invalid|example|test|localhost)$|^example\.(?:com|org|net)$/i;

/**
 * Public hosts that identify nobody (a message that links to the product, the platform or the social network is
 * not a leak). Extend per run with `allowDomains`; a host not listed here is reported as a warning.
 */
export const PUBLIC_DOMAINS: readonly string[] = [
  'mongodb.com',
  'meetup.com',
  'linkedin.com',
  'lu.ma',
  'luma.com',
  'github.com',
  'google.com',
  'youtube.com',
  'zoom.us',
  'slack.com',
  'twitter.com',
  'x.com',
  'facebook.com',
  'instagram.com',
  'wikipedia.org',
];

const TLDS =
  'com|org|net|io|dev|ai|app|co|info|biz|edu|gov|eu|me|tv|xyz|cloud|design|tech|agency|studio|pt|es|fr|de|uk|it|nl|be|ch|at|se|no|dk|fi|ie|pl|ua|ru|us|ca|br|in|jp|cn|au|nz|lu|lt|link|ly|gl|gle|gg|sh|so|to|page|site|online|live|events|blog|news';
/** A bare host or a URL host with a known top-level domain. Shared with the anonymiser. */
export const HOST = new RegExp(
  `(?<![\\w@.-])((?:[a-z0-9][a-z0-9-]*\\.)+(?:${TLDS}))(?![\\w-])`,
  'gi',
);
/** A URL, up to whitespace or a closing bracket or quote. Shared with the anonymiser. */
export const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

/**
 * A CANDIDATE phone number: digits with the separators people put between them, standing on its own (not part of
 * a longer word or id: no letter, digit, `#`, `/` or `-`-joined digits on either side). `isPhoneShaped` then
 * decides.
 */
const PHONE_CANDIDATE = /(?<![\w#/.+-])(?:\+|\(\+?)?\d[\d ().-]*\d\)?(?![\w#/-]|\.\d)/g;
// A vanity number: 888-GO-MARLO.
const VANITY = /\b\d{3}[-. ](?:[A-Z]{2,}[-. ]?)+[A-Z]{2,}\b/g;
const DATEISH = /^\d{4}-\d{2}-\d{2}$|^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/;
const IP = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * The shape of a phone number, not any run of digits:
 *  - with a leading `+` (or `(+`): 7 to 15 digits, any conventional separators;
 *  - written in groups (space, dot, hyphen, brackets): 7 to 15 digits, no group longer than 5 digits, single
 *    separators (a bracket and a space count as one);
 *  - one unbroken run: 9 to 15 digits. Portuguese numbers have nine; a 7- or 8-digit run on its own is an order
 *    or ticket number far more often than a dialable phone. Longer than 15 is an id (Slack, LinkedIn), never a
 *    phone (E.164 caps a number at 15 digits).
 * Dates and IPv4 addresses are not phone numbers.
 */
export function isPhoneShaped(candidate: string): boolean {
  const s = candidate.trim();
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return false;
  if (DATEISH.test(s) || IP.test(s)) return false;
  if (/^\(?\+/.test(s)) return true;
  const groups = s.split(/[^\d]+/).filter(Boolean);
  if (groups.length === 1) return digits.length >= 9;
  if (groups.some((g) => g.length > 5)) return false;
  // separators between groups: one character, or a closing bracket followed by a space
  return s
    .replace(/^\(/, '')
    .split(/\d+/)
    .filter(Boolean)
    .every((sep) => /^(?:[ .-]|\) ?|\)-)$/.test(sep));
}

/** URL spans: digits in a URL path are ids, not phone numbers (a phone in a link is the anonymiser's job). */
const urlSpans = (text: string): [number, number][] =>
  [...text.matchAll(URL_RE)].map((m) => [m.index, m.index + m[0].length]);

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * @param knownNames real names of people the system knows (the pseudonym map's keys). One that survived
 * anonymisation is personal data, and refuses the file.
 */
export function findResiduals(
  text: string,
  allowDomains: readonly string[] = [],
  knownNames: readonly string[] = [],
): Residual[] {
  const found: Residual[] = [];
  const allowed = [...PUBLIC_DOMAINS, ...allowDomains].map((d) => d.toLowerCase());
  const ok = (host: string): boolean => {
    const h = host.toLowerCase();
    return FICTIONAL_DOMAIN.test(h) || allowed.some((d) => h === d || h.endsWith(`.${d}`));
  };
  for (const m of text.matchAll(EMAIL)) {
    const host = m[0].slice(m[0].indexOf('@') + 1);
    if (!FICTIONAL_DOMAIN.test(host)) found.push({ kind: 'email address', match: m[0] });
  }
  const urls = urlSpans(text);
  for (const m of text.matchAll(PHONE_CANDIDATE)) {
    if (urls.some(([a, b]) => m.index >= a && m.index < b)) continue;
    if (isPhoneShaped(m[0])) found.push({ kind: 'phone number', match: m[0].trim() });
  }
  for (const m of text.matchAll(VANITY)) found.push({ kind: 'phone number', match: m[0] });
  for (const name of knownNames) {
    if (name.trim().length < 4) continue; // a two- or three-letter key matches too much to mean anything
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(name.trim())}(?![\\p{L}\\p{N}])`, 'iu');
    const hit = re.exec(text);
    if (hit) found.push({ kind: 'personal name', match: hit[0] });
  }
  for (const m of text.matchAll(HOST)) {
    const host = m[1] ?? '';
    // an address host was already judged above; a bare domain or a URL host is judged here
    if (!ok(host)) found.push({ kind: 'domain', match: host });
  }
  return found;
}
