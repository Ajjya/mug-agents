import { z } from 'zod';
import { maskPersonalData, stripUrlQueries } from './redact.js';
import { HOST, URL_RE } from './residual.js';

/**
 * A bare host with a path after it (`mdb.link/abc`, `linkedin.com/company/x`). The path makes it a link whatever
 * the top-level domain, so this does not depend on the list a bare host without a path does.
 */
const BARE_LINK = /(?<![\w@./-])((?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,24})(\/[^\s<>"')\]]*)/gi;

/**
 * Deterministic anonymisation for the golden set, in code (spec 8): real names, addresses and
 * organisations become stable FICTIONAL ones through a mapping file the organiser keeps out of git, so
 * the same person is the same pseudonym in every message and the set stays internally consistent.
 *
 * What it replaces: every key already in the mapping, every address found in the text, and whatever
 * the caller registers (the sender and recipients of a message, the speakers and organisations the
 * system knows, the people and organisations the model's proposed labels name). Names come from fixed
 * lists of obviously fictional ones (the same rule as the committed sample corpus). Anonymisation is
 * hygiene, not a guarantee: a set that came from real mail is stored only where git ignores it.
 */

export const PseudonymMapSchema = z
  .object({
    people: z.record(z.string(), z.string()),
    organisations: z.record(z.string(), z.string()),
    addresses: z.record(z.string(), z.string()),
    /** Real host -> fictional host. Optional: mapping files written before hosts were pseudonymised lack it. */
    hosts: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type PseudonymMap = z.infer<typeof PseudonymMapSchema>;

export const emptyMap = (): PseudonymMap => ({
  people: {},
  organisations: {},
  addresses: {},
  hosts: {},
});

const FIRST = [
  'Wendeline',
  'Ignatius',
  'Zara',
  'Otto',
  'Mira',
  'Pip',
  'Barnaby',
  'Perpetua',
  'Cornelius',
  'Elowen',
  'Thaddeus',
  'Marigold',
  'Fitzwilliam',
  'Odalys',
  'Bartholomew',
  'Seraphina',
  'Quentin',
  'Rosalind',
];
const LAST = [
  'Gooseberry',
  'Fogwhistle',
  'Quillfeather',
  'Brambleworth',
  'Vantablack',
  'Lanternfield',
  'Thistlewick',
  'Marmaladeson',
  'Crumpetbottom',
  'Pennywhistle',
  'Dandelion',
  'Cobblestone',
  'Featherstonehaugh',
  'Higglebottom',
  'Periwinkle',
  'Snodgrass',
  'Wigglesworth',
  'Tumbleweed',
];
const ORGS = [
  'Cogwheel & Marmalade Ltd.',
  'Teapot Analytics',
  'Lantern Works',
  'Brassbutton & Daughters',
  'Gizmo Hollow Systems',
  'Pickle Quay Studios',
  'The Nimble Thimble Co.',
  'Turnip Row Software',
  'Hedgehog Logistics',
  'Marzipan Data',
];

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

/** An address with its `@` percent-encoded (`name%40host.com`), which the plain pattern does not see. */
const PERCENT_EMAIL = /[\w.+-]+%40[\w-]+(?:\.[\w-]+)+/gi;
/** A long run of base64 or base64url characters: a candidate encoded blob. */
const TOKEN = /[A-Za-z0-9+/_-]{16,}={0,2}/g;
/** A long run of hex digits: an address spelled out byte by byte. */
const HEX = /\b(?:[0-9a-f]{2}){12,}\b/gi;
const EMAIL_ONCE = new RegExp(EMAIL.source);
/** `tel:`, `sms:` and similar links: the number sits in the href, often percent-encoded, which no phone pattern sees. */
const PHONE_URI = /\b(?:tel|sms|smsto|callto|facetime|whatsapp):[^\s<>"')\]]*/gi;
/** `https://wa.me/<number>` and `api.whatsapp.com/send?phone=<number>` carry the number as a path or query. */
const WA_LINK = /\b(?:wa\.me\/\+?\d[\d%A-Za-z]*|api\.whatsapp\.com\/send\?[^\s<>"')\]]*)/gi;
/** `mailto:` with its whole tail (addresses, then `?subject=...&body=...`). */
const MAILTO = /\bmailto:[^\s<>"')\]]*/gi;

/**
 * A rough romanisation of Cyrillic, reduced to a SKELETON so that "Владислава Приходько" and the Latin
 * "Vladyslava Prykhodko" (or Russian-style "Vladislava Prikhodko") compare equal: y/j/i are one letter,
 * kh and x one, g and h one, soft signs vanish. Ukrainian and Russian, which is what the mailbox holds.
 */
const CYR: Record<string, string> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  ґ: 'g',
  д: 'd',
  е: 'e',
  є: 'ie',
  ж: 'zh',
  з: 'z',
  и: 'i',
  і: 'i',
  ї: 'i',
  й: 'i',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'x',
  ц: 'ts',
  ч: 'ch',
  ш: 'sh',
  щ: 'shch',
  ю: 'iu',
  я: 'ia',
  ы: 'i',
  э: 'e',
  ь: '',
  ъ: '',
  "'": '',
  '’': '',
};
const romaniseCyrillic = (s: string): string => s.toLowerCase().replace(/./gsu, (c) => CYR[c] ?? c);
const skeleton = (latin: string): string =>
  latin
    .toLowerCase()
    .replace(/kh/g, 'x')
    .replace(/ya/g, 'ia')
    .replace(/yu/g, 'iu')
    .replace(/[yj]/g, 'i')
    .replace(/h/g, 'g')
    .replace(/[^a-z]/g, '');
const CYRILLIC_WORD = /\p{Script=Cyrillic}[\p{Script=Cyrillic}'’-]*/gu;
const isCyrillic = (s: string): boolean => /\p{Script=Cyrillic}/u.test(s);

/**
 * A candidate blob, as the pattern found it. `/` is part of standard base64 but also the separator in a URL path,
 * so it is tried whole first, then piece by piece (only the offending piece is replaced, the path stays).
 */
function scrubToken(token: string, replacement: () => string): string {
  if (tokenHidesAddress(token)) return replacement();
  if (!token.includes('/')) return token;
  return token
    .split('/')
    .map((piece) => (piece.length >= 16 && tokenHidesAddress(piece) ? replacement() : piece))
    .join('/');
}

/** Does this token, base64 or base64url decoded (up to three layers deep), contain an address? */
export function tokenHidesAddress(token: string, depth = 0): boolean {
  if (depth > 2) return false;
  const standard = token.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  let decoded: string;
  try {
    decoded = Buffer.from(standard, 'base64').toString('latin1');
  } catch {
    return false;
  }
  if (EMAIL_ONCE.test(decoded)) return true;
  // base64 of base64: look for a further blob inside what came out
  return (decoded.match(TOKEN) ?? []).some((inner) => tokenHidesAddress(inner, depth + 1));
}

const safeDecode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

export class Pseudonymiser {
  readonly map: PseudonymMap;

  constructor(map: PseudonymMap = emptyMap()) {
    this.map = structuredClone(map);
    this.map.hosts ??= {};
  }

  private get hosts(): Record<string, string> {
    return (this.map.hosts ??= {});
  }

  /**
   * A whole host, replaced as a whole: `mongodb.com` and `mongodb.zoom.com` each get their own fictional host,
   * stable through the mapping file. Never a token inside it ("Gizmo Hollow Systems 2.com" is debris the scan
   * then flags, and noise the model reads).
   */
  host(real: string): string {
    const key = real.trim().toLowerCase();
    return (this.hosts[key] ||= `site${String(Object.keys(this.hosts).length + 1)}.example`);
  }

  /**
   * Does this host name someone or something we pseudonymise? The same boundary test the name pass uses (so any
   * host that pass would have cut into is caught), plus a label that IS a known name with its spaces and hyphens
   * gone (`anacosta.dev`, `ana-costa.dev`).
   */
  private pathCache: { size: number; patterns: { re: RegExp; slug: string }[] } = {
    size: -1,
    patterns: [],
  };

  /**
   * Every known name as it appears in a URL path: words joined by spaces, `-`, `_`, `.`, `+` or `%20`, or run
   * together (`/in/anacosta`). Longest first. Rebuilt only when a name is added.
   */
  private pathPatterns(): { re: RegExp; slug: string }[] {
    const entries = [...Object.entries(this.map.people), ...Object.entries(this.map.organisations)];
    if (this.pathCache.size === entries.length) return this.pathCache.patterns;
    const slug = (x: string): string =>
      x
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '-')
        .replace(/^-+|-+$/g, '');
    const patterns = entries
      .filter(([real]) => real.trim().length >= 2)
      .sort((a, b) => b[0].length - a[0].length)
      .map(([real, fake]) => {
        const words = real
          .trim()
          .split(/[^\p{L}\p{N}]+/u)
          .filter(Boolean)
          .map(escapeRe);
        const forms = [words.join('(?:[\\s_.+-]|%20)+')];
        if (words.length > 1 && words.join('').length >= 4) forms.push(words.join(''));
        return {
          re: new RegExp(`(?<![\\p{L}\\p{N}])(?:${forms.join('|')})(?![\\p{L}\\p{N}])`, 'giu'),
          slug: slug(fake),
        };
      });
    this.pathCache = { size: entries.length, patterns };
    return patterns;
  }

  private pathNames(rest: string, hold: (fake: string) => string): string {
    if (rest === '') return rest;
    let out = rest;
    for (const p of this.pathPatterns()) out = out.replace(p.re, () => hold(p.slug));
    return out;
  }

  private hostCache = { size: -1, verdicts: new Map<string, boolean>() };

  private hostNamesSomeone(host: string): boolean {
    const size = Object.keys(this.map.people).length + Object.keys(this.map.organisations).length;
    if (this.hostCache.size !== size) this.hostCache = { size, verdicts: new Map() };
    const key = host.toLowerCase();
    const cached = this.hostCache.verdicts.get(key);
    if (cached !== undefined) return cached;
    const verdict = this.hostNamesSomeoneUncached(key);
    this.hostCache.verdicts.set(key, verdict);
    return verdict;
  }

  private hostNamesSomeoneUncached(host: string): boolean {
    const names = [...Object.keys(this.map.people), ...Object.keys(this.map.organisations)].filter(
      (n) => n.trim().length >= 2,
    );
    const compact = (x: string): string => x.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const labels = host.toLowerCase().split('.').map(compact);
    return names.some(
      (n) =>
        new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(n.trim())}(?![\\p{L}\\p{N}])`, 'iu').test(host) ||
        (compact(n).length >= 4 && labels.includes(compact(n))),
    );
  }

  /** Next unused fictional name. Deterministic: the n-th new person is always the n-th combination. */
  private nextPerson(): string {
    const n = Object.keys(this.map.people).length;
    const first = FIRST[n % FIRST.length] ?? 'Person';
    const last = LAST[(n * 7 + Math.floor(n / FIRST.length)) % LAST.length] ?? 'Example';
    const round = Math.floor(n / (FIRST.length * LAST.length));
    return round === 0 ? `${first} ${last}` : `${first} ${last} ${String(round + 1)}`;
  }

  private nextOrganisation(): string {
    const n = Object.keys(this.map.organisations).length;
    const base = ORGS[n % ORGS.length] ?? 'Example Co.';
    return n < ORGS.length ? base : `${base} ${String(Math.floor(n / ORGS.length) + 1)}`;
  }

  private nextAddress(): string {
    return `person${String(Object.keys(this.map.addresses).length + 1)}@example.invalid`;
  }

  person(real: string): string {
    const key = real.trim();
    return (this.map.people[key] ||= this.nextPerson());
  }

  organisation(real: string): string {
    const key = real.trim();
    return (this.map.organisations[key] ||= this.nextOrganisation());
  }

  address(real: string): string {
    const key = real.trim().toLowerCase();
    return (this.map.addresses[key] ||= this.nextAddress());
  }

  /** Registers a name or organisation so the next `text()` call replaces it (and fixes its pseudonym). */
  learn(kind: 'person' | 'organisation', real: string | undefined): void {
    if (!real || real.trim().length < 2) return;
    if (kind === 'person') this.person(real);
    else this.organisation(real);
  }

  /**
   * Cyrillic names. A name registered in Cyrillic is replaced by the loop in `text()` like any other (the
   * match is Unicode-aware). A name registered in LATIN is also replaced where the text spells it in Cyrillic:
   * the words are romanised and compared as skeletons, so "Владислава Приходько" is the person
   * "Vladyslava Prykhodko". Inflected forms (Владиславі) are not recognised: a known gap.
   */
  private cyrillicNames(text: string, hold: (fake: string) => string): string {
    const known = Object.entries(this.map.people)
      .filter(([real]) => !isCyrillic(real))
      .map(([real, fake]) => ({ words: real.split(/\s+/).map(skeleton).filter(Boolean), fake }))
      .filter((k) => k.words.length > 0);
    if (known.length === 0 || !isCyrillic(text)) return text;
    const spans = [...text.matchAll(CYRILLIC_WORD)];
    const hits: { start: number; end: number; fake: string }[] = [];
    for (let i = 0; i < spans.length; i++) {
      for (const k of [...known].sort((a, b) => b.words.length - a.words.length)) {
        const run = spans.slice(i, i + k.words.length);
        if (run.length !== k.words.length) continue;
        const first = run[0];
        const last = run[run.length - 1];
        if (!first || !last) continue;
        // Only whitespace between the words of one name.
        const joined = run.every(
          (w, j) =>
            j === 0 ||
            /^\s+$/.test(
              text.slice((run[j - 1]?.index ?? 0) + (run[j - 1]?.[0].length ?? 0), w.index),
            ),
        );
        if (!joined) continue;
        const same = run.every((w, j) => skeleton(romaniseCyrillic(w[0])) === k.words[j]);
        const reversed =
          run.length > 1 &&
          run.every((w, j) => skeleton(romaniseCyrillic(w[0])) === k.words[k.words.length - 1 - j]);
        if (same || reversed) {
          hits.push({ start: first.index, end: last.index + last[0].length, fake: k.fake });
          i += run.length - 1;
          break;
        }
      }
    }
    let out = text;
    for (const h of hits.reverse()) out = out.slice(0, h.start) + hold(h.fake) + out.slice(h.end);
    return out;
  }

  /**
   * Replaces everything known, longest first, case-insensitively; then masks phones and postal lines.
   * Each match becomes a placeholder first and the placeholders become pseudonyms at the end, so a
   * pseudonym can never be re-matched by a later (shorter) real name.
   */
  text(input: string): string {
    const slots: string[] = [];
    const hold = (fake: string): string => {
      slots.push(fake);
      return `\uE000${String(slots.length - 1)}\uE001`;
    };
    // Before anything else: the places an address hides that the plain pattern cannot see.
    let out = stripUrlQueries(input)
      .replace(PERCENT_EMAIL, (m) =>
        hold(this.address(decodeURIComponent(m.replace(/%40/gi, '@')))),
      )
      .replace(HEX, (h) =>
        EMAIL_ONCE.test(Buffer.from(h, 'hex').toString('latin1'))
          ? hold('[encoded-address-removed]')
          : h,
      )
      .replace(TOKEN, (t) => scrubToken(t, () => hold('[encoded-address-removed]')));
    // Links carry what their visible text may already have lost: the href is redacted whether or not the text was.
    out = out
      .replace(PHONE_URI, (m) => hold(`${m.slice(0, m.indexOf(':') + 1)}[phone]`))
      .replace(WA_LINK, () => hold('wa.me/[phone]'))
      .replace(MAILTO, (m) =>
        hold(
          `mailto:${(m.slice(7).split('?', 1)[0] ?? '')
            .split(',')
            .filter((a) => a.trim() !== '')
            .map((a) => this.address(safeDecode(a)))
            .join(',')}`,
        ),
      );
    out = out.replace(EMAIL, (m) => hold(this.address(m)));
    // Hosts, whole, before the name pass can cut into them: a URL's host (whatever its top-level domain), then a
    // bare host. One that names nobody we know stays as it is (a public site; the scan warns about it).
    const wholeHost = (h: string): string => (this.hostNamesSomeone(h) ? hold(this.host(h)) : h);
    // Names inside a URL's path become the pseudonym as a slug (`/company/gizmo-hollow-systems-2`), never the
    // pseudonym with its spaces, which breaks the link and is noise for the model.
    const path = (rest: string): string => this.pathNames(rest, hold);
    out = out
      .replace(URL_RE, (url) =>
        url.replace(
          /^(https?:\/\/)([^/:?#]+)(.*)$/is,
          (_m, scheme: string, h: string, rest: string) => scheme + wholeHost(h) + path(rest),
        ),
      )
      .replace(BARE_LINK, (_m, h: string, rest: string) => wholeHost(h) + path(rest))
      .replace(HOST, (h) => wholeHost(h));
    const pairs: [string, string][] = [
      ...Object.entries(this.map.people),
      ...Object.entries(this.map.organisations),
    ].filter(([real]) => real.length >= 2);
    for (const [real, fake] of pairs.sort((a, b) => b[0].length - a[0].length)) {
      out = out.replace(
        new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(real)}(?![\\p{L}\\p{N}])`, 'giu'),
        () => hold(fake),
      );
    }
    out = this.cyrillicNames(out, hold);
    out = maskPersonalData(out);
    return out.replace(/\uE000(\d+)\uE001/g, (_m, n: string) => slots[Number(n)] ?? '');
  }
}
