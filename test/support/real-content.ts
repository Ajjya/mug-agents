import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { receiptText } from '../../src/events/receipt-text.js';
import { photoSource } from '../../src/intake/note/apply.js';
import { isPhoneShaped, URL_RE } from '../../src/inbox/residual.js';

/**
 * Whether anything real is in the files git would publish: what is under private/, in .env and in the database, looked
 * for in every tracked file and every file about to be (names and lines). Used by test/unit/no-real-content.test.ts.
 *
 * It finds what is COPIED: an address, a phone number, a link, an id, a stored name, a line of a receipt, six words in
 * a row of a mail, a note, a post or a talk. It does not find a paraphrase, or a name nothing here has stored.
 *
 * It cannot tell a name that LEAKED from a name that MUST BE THERE: both are a stored name in a tracked file. The
 * organiser's name is in the licence, and in src/inbox/anonymise.ts as the documented example of the function whose job
 * is to recognise it. Only a person can say which it is, so what belongs is written in ACCEPTED, each with why, and
 * everything else fails.
 */

export interface Real {
  /** Whole values: matched as whole words, whatever the case. What kind -> values. */
  values: Map<string, string>;
  /** Runs of words, normalised, by the number of words in a run. */
  runs: Map<string, string>;
  /** SHA-256 of every private file: a copy of one is found whatever its kind, a photo included. */
  hashes: Map<string, string>;
  /** What was there and could not be read, and is therefore NOT compared. */
  unread: string[];
  /** What was left out on purpose. */
  left: string[];
  /** How many texts were compared. */
  texts: number;
}
export const nothing = (): Real => ({
  values: new Map(),
  runs: new Map(),
  hashes: new Map(),
  unread: [],
  left: [],
  texts: 0,
});

const PROSE_RUN = 6;
const RECEIPT_RUN = 5;

const norm = (s: string): string => s.normalize('NFC').toLowerCase();
const words = (s: string): string[] => norm(s).match(/[\p{L}\p{N}]+/gu) ?? [];
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const DIGITS = /(?<![\w#/.,+-])(?:\+|\(\+?)?\d[\d ().-]*\d\)?(?![\w#/-]|[.,]\d)/g;
/** Letters and digits mixed, 16 or more: an invitation link, a message id, a file id. */
const TOKEN = /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{16,}/g;

function add(real: Real, kind: string, value: string | undefined): void {
  const v = norm(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (v.length >= 5 && !real.values.has(v)) real.values.set(v, kind);
}
function addRuns(real: Real, kind: string, text: string, size: number): void {
  for (const line of size === RECEIPT_RUN ? text.split('\n') : [text]) {
    // A link is compared whole, and its long ids: not as words.
    const w = words(line.replace(URL_RE, ' '));
    for (let i = 0; i + size <= w.length; i++) {
      const run = w.slice(i, i + size).join(' ');
      if (!real.runs.has(run)) real.runs.set(run, kind);
    }
  }
}

/** What identifies somebody, wherever it stands: addresses, numbers, links, ids. */
export function addFacts(real: Real, from: string, text: string): void {
  for (const m of text.match(EMAIL) ?? []) add(real, `an address in ${from}`, m);
  for (const m of text.match(URL_RE) ?? [])
    if (m.length > 24) add(real, `a link in ${from}`, m.replace(/[.,;:]+$/, ''));
  const plain = text.replace(URL_RE, ' ');
  for (const m of (plain.match(DIGITS) ?? []).map((d) => d.replace(/^\((.*)\)$/, '$1')))
    if (isPhoneShaped(m)) add(real, `a number in ${from}`, m);
  for (const m of text.match(TOKEN) ?? []) add(real, `an id in ${from}`, m);
}
/** One of one word is not compared: "Front", "Community" and a first name are ordinary words too. */
export const addName = (real: Real, from: string, name: string): void => {
  if (words(name).length > 1) add(real, `a name in ${from}`, name);
};
export const addProse = (real: Real, from: string, text: string): void => {
  addFacts(real, from, text);
  addRuns(real, `words of ${from}`, text, PROSE_RUN);
};
/** Line by line, and shorter runs: a receipt's line is short, and all of it is somebody's shopping. */
export const addReceipt = (real: Real, from: string, text: string): void => {
  addFacts(real, from, text);
  addRuns(real, `a line of ${from}`, text, RECEIPT_RUN);
};

const TEXT = /^\.(?:txt|md|json|jsonl|tsv|csv|log|svg|html|xml|eml)$/i;
const OFFICE = /^\.(?:xlsx|docx|pptx)$/i;
const officeText = (path: string): string | undefined => {
  const r = spawnSync('unzip', ['-p', path, '*.xml'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  return r.status === 0 ? r.stdout.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&') : undefined;
};

/**
 * Written by this program about its own work, in its own words, which are in the code too: their sentences are not
 * compared. Their addresses, numbers, links and ids are.
 */
const OWN_WORDS =
  /^(?:evals|daily|docs|inbox|organisations|events\/candidate-aliases|tasks\/(?:measure|timing))\b/;
/** MongoDB's design kit and its fonts: not the organiser's, and its wording is on every deck. */
const NOT_OURS = /^(?:design|deck\/(?:kit\.pptx|fonts|venv|work|proof))/;

/**
 * Values the program itself writes into the record, whole. The record is copied into private/ (removed/), so they stand there
 * among the organiser's data without being any of it. One is not learned when it is ALL the value: the same words inside
 * anything longer were written by somebody, and are learned. Each is made by the function that writes it, so it cannot
 * be about words the program no longer uses, and a test fails when no tracked file has them.
 */
export const PROGRAM_WRITES: readonly { why: string; is: RegExp; example: string }[] = [
  {
    why: 'Where a speaker photo sent to the bot is from: speakers[].photo.source, written by src/intake/note/apply.ts.',
    is: new RegExp(`^${photoSource('DAY').replace('DAY', String.raw`\d{4}-\d\d-\d\d`)}$`),
    example: photoSource('2026-12-31'),
  },
];

/** private/, file by file. `read` reads a PDF or a photo (macOS); what it cannot is reported in `unread`. */
export function readPrivate(
  real: Real,
  root = 'private',
  read: (path: string) => string = (p) => receiptText(p).text,
  programWrites: readonly { is: RegExp }[] = PROGRAM_WRITES,
): Real {
  const seen = new Set<string>();
  const file = (path: string): void => {
    const at = path.slice(root.length + 1);
    if (basename(path) === '.DS_Store') return;
    if (NOT_OURS.test(at)) {
      real.left.push(at);
      return;
    }
    const bytes = readFileSync(path);
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length > 0) real.hashes.set(hash, dirname(at));
    // The same receipt is kept in more than one place.
    if (seen.has(hash)) return;
    seen.add(hash);
    const ext = extname(path);
    const from = `private/${dirname(at)}`;
    let text: string | undefined;
    let receipt = false;
    if (TEXT.test(ext)) text = bytes.toString('utf8');
    else if (OFFICE.test(ext)) text = officeText(path);
    else
      try {
        text = read(path);
        receipt = true;
      } catch {
        text = undefined;
      }
    if (text === undefined) {
      real.unread.push(at);
      return;
    }
    real.texts += 1;
    if (basename(path) === '.pseudonyms.json') {
      // Real -> fictional: the keys are the real ones. The values are invented, and are in the tests on purpose.
      const map = JSON.parse(text) as Record<string, Record<string, string>>;
      for (const [kind, pairs] of Object.entries(map))
        for (const k of Object.keys(pairs))
          if (kind !== 'hosts') addName(real, `private/${at} (${kind})`, k);
    } else if (receipt || /\/receipts?\//.test(`/${at}`))
      addReceipt(real, from, strings(ext, text, programWrites, COPIED));
    else if (OWN_WORDS.test(at) || OFFICE.test(ext)) addFacts(real, from, text);
    else addProse(real, from, strings(ext, text, programWrites));
  };
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (NOT_OURS.test(path.slice(root.length + 1)) && e.isDirectory()) {
        real.left.push(path.slice(root.length + 1));
        continue;
      }
      if (e.isDirectory()) walk(path);
      else if (lstatSync(path).isFile()) file(path);
      else real.unread.push(path.slice(root.length + 1));
    }
  };
  walk(root);
  return real;
}

/** What a receipt draft copies from the receipt. Its flags and rules are the program's words. */
const COPIED = new Set(['text', 'merchant', 'printedMerchant', 'description']);

/** The values of a JSON file, one per line: its keys are the program's words. */
function strings(
  ext: string,
  text: string,
  programWrites: readonly { is: RegExp }[],
  only?: ReadonlySet<string>,
): string {
  if (!/^\.jsonl?$/i.test(ext)) return text;
  const out: string[] = [];
  const walk = (o: unknown, key = ''): void => {
    if (typeof o === 'string') {
      if ((only === undefined || only.has(key)) && !programWrites.some((p) => p.is.test(o)))
        out.push(o);
    } else if (Array.isArray(o))
      o.forEach((x) => {
        walk(x, key);
      });
    else if (o !== null && typeof o === 'object')
      for (const [k, v] of Object.entries(o)) walk(v, k);
  };
  try {
    for (const t of ext === '.jsonl' ? text.split('\n').filter(Boolean) : [text])
      walk(JSON.parse(t));
  } catch {
    return text;
  }
  return out.join('\n');
}

/** Settings that differ from the example's. */
export function readEnv(real: Real, env: string, example: string): Real {
  const read = (s: string): Map<string, string> =>
    new Map(
      [...s.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=(.*)$/gm)].map((m) => [
        m[1] ?? '',
        (m[2] ?? '').trim().replace(/^(["'])(.*)\1$/, '$2'),
      ]),
    );
  const known = read(example);
  for (const [k, v] of read(env.replace(/^#.*$/gm, '')))
    if (v !== known.get(k)) add(real, `the setting ${k}`, v);
  return real;
}

/** What is compared of a collection: names, and what people wrote. The program's own sentences are not. */
const NAMES: Record<string, string[]> = {
  speakers: ['name'],
  contacts: ['name'],
  organisations: ['name', 'aliases', 'address'],
  // A title can be shorter than a run of words: it is looked for whole.
  events: ['title', 'theme', 'speakers.title', 'speakers.displayTitle'],
  inbound_messages: ['from.name', 'to.name', 'cc.name', 'replyTo.name', 'postalAddresses'],
  candidate_threads: ['from.name'],
};
const PROSE: Record<string, string[]> = {
  inbound_messages: ['subject', 'bodyText', 'bodyFull'],
  candidate_threads: ['subject'],
  organisations: ['notes'],
  events: [
    'title',
    'notes',
    'theme',
    'capacity.source.quote',
    'speakers.title',
    'speakers.abstract',
    'speakers.aboutTheAuthor',
    'listing.headline',
    'listing.description',
    'listing.outro',
    'outcome.wentWell',
    'outcome.wentBadly',
  ],
  proposals: ['payload.text', 'payload.caption'],
  telegram_notes: ['text'],
};
const RECEIPT: Record<string, string[]> = { events: ['expenses.receipt.lines.text'] };

/** One stored document. */
export function addDocument(real: Real, collection: string, doc: unknown): void {
  const from = `the database, ${collection}`;
  const is = (list: Record<string, string[]>, path: string): boolean =>
    list[collection]?.includes(path) ?? false;
  const walk = (o: unknown, path: string): void => {
    if (typeof o === 'string') {
      if (is(NAMES, path)) addName(real, `${from}.${path}`, o);
      if (is(PROSE, path)) addProse(real, `${from}.${path}`, o);
      else if (is(RECEIPT, path)) addReceipt(real, `${from}.${path}`, o);
      else addFacts(real, `${from}.${path}`, o);
    } else if (Array.isArray(o))
      o.forEach((x) => {
        walk(x, path);
      });
    else if (o !== null && typeof o === 'object' && !(o instanceof Date) && !('_bsontype' in o))
      for (const [k, v] of Object.entries(o)) walk(v, path === '' ? k : `${path}.${k}`);
  };
  walk(doc, '');
}

/** One thing found. `where` and `text` are the tracked side only: nothing private is printed that is not public already. */
export interface Found {
  where: string;
  text: string;
  as: string;
}

/** Words that are known, stored, and meant to be public. A part of a phrase is accepted with it. */
export interface Accepted {
  phrases: string[] | RegExp;
  why: string;
}

const EDGE = /[\p{L}\p{N}]/u;
/** Every place `value` stands in `line` as whole words. */
function standsIn(line: string, value: string): boolean {
  for (let i = line.indexOf(value); i >= 0; i = line.indexOf(value, i + 1))
    if (!EDGE.test(line[i - 1] ?? ' ') && !EDGE.test(line[i + value.length] ?? ' ')) return true;
  return false;
}

/** The files, their names and their lines, against what is real. */
export function compare(
  real: Real,
  files: { path: string; bytes: Buffer }[],
  accepted: readonly Accepted[] = [],
): { found: Found[]; unread: string[] } {
  const found: Found[] = [];
  const unread: string[] = [];
  const padded = (t: string): string => ` ${words(t).join(' ')} `;
  const phrases = accepted.flatMap((a) => (Array.isArray(a.phrases) ? a.phrases.map(padded) : []));
  const patterns = accepted.flatMap((a) => (a.phrases instanceof RegExp ? [a.phrases] : []));
  const fine = (t: string): boolean =>
    phrases.some((x) => x.includes(padded(t))) || patterns.some((x) => x.test(t));
  // By first word, so that each line is asked only about values that could be in it.
  const byWord = new Map<string, string[]>();
  for (const v of real.values.keys()) {
    const first = words(v)[0];
    if (first === undefined) continue;
    byWord.set(first, [...(byWord.get(first) ?? []), v]);
  }
  const line = (where: string, raw: string): void => {
    const low = norm(raw).replace(/\s+/g, ' ');
    const all = words(raw);
    const w = words(raw.replace(URL_RE, ' '));
    for (const first of new Set(all))
      for (const v of byWord.get(first) ?? [])
        if (standsIn(low, v) && !fine(v))
          found.push({ where, text: v, as: real.values.get(v) ?? '' });
    for (const size of [PROSE_RUN, RECEIPT_RUN])
      for (let i = 0; i + size <= w.length; i++) {
        const run = w.slice(i, i + size).join(' ');
        const as = real.runs.get(run);
        if (as !== undefined && !fine(run)) found.push({ where, text: run, as });
      }
  };
  for (const { path, bytes } of files) {
    line(`${path} (its name)`, path);
    const as = real.hashes.get(createHash('sha256').update(bytes).digest('hex'));
    if (as !== undefined)
      found.push({ where: path, text: 'the whole file', as: `a copy of a file in private/${as}` });
    let text: string | undefined;
    if (!bytes.includes(0)) text = bytes.toString('utf8');
    else if (OFFICE.test(extname(path)) && existsSync(path)) text = officeText(path);
    if (text === undefined) unread.push(path);
    else
      text.split('\n').forEach((l, i) => {
        line(`${path}:${String(i + 1)}`, l);
      });
  }
  return { found, unread };
}

/** What git tracks, what it would on the next `git add`, and the messages of the commits no remote has yet. */
export function publishable(): { path: string; bytes: Buffer }[] {
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  });
  if (r.status !== 0) throw new Error('git could not list the files: nothing was checked');
  const log = spawnSync('git', ['log', '--format=%h%x00%B%x01', 'HEAD', '--not', '--remotes'], {
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  });
  if (log.status !== 0) throw new Error('git could not list the commits: nothing was checked');
  return [
    ...r.stdout
      .split('\0')
      .filter((p) => p !== '' && existsSync(p) && lstatSync(p).isFile())
      .map((path) => ({ path, bytes: readFileSync(path) })),
    ...log.stdout.split('\x01').flatMap((c) => {
      const [hash = '', message = ''] = c.trim().split('\0');
      return hash === '' ? [] : [{ path: `commit ${hash}`, bytes: Buffer.from(message) }];
    }),
  ];
}

/**
 * Stored here, in a tracked file, and rightly so. Each entry says why, so that nobody argues it twice. A NEW hit is not
 * added here to make the test pass: first ask whether it was copied from something private.
 */
export const ACCEPTED: readonly Accepted[] = [
  {
    why: "An event's date and the February title are public the moment the event is listed. Decided 2026-12-31: they stay in the tests, and are not to be argued again.",
    phrases: ['Vector search in production'],
  },
  {
    why: "The same title, the same decision, with the deck's own label before it. The deck's state (private/deck/state) keeps the label and the title as two values side by side, and values side by side are read as one run of words. Agreed 2027-01-02: the rule is widened, the test that says it is not changed.",
    phrases: ['event title: Vector search in production'],
  },
  {
    why: 'A date on its own, however it is written: the same decision.',
    phrases:
      /^\(?(?!\d{5})(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|march|april|may|june|july|august|september|october|november|december|(?:19|20)\d\d|\d{1,2}|[\s-]+)+\)?$/,
  },
  {
    why: 'A name that MUST be there: the author, in the licence and the package, and as the documented example of the function whose job is to recognise the name (src/inbox/anonymise.ts and its tests).',
    phrases: ['Vladyslava Prykhodko'],
  },
  {
    why: 'Public groups and what their joint meetups are called. Who hosts a meetup is on its page.',
    phrases: [
      'MongoDB User Group Lisbon',
      'MongoDB Community Hub',
      'MUG Lisbon x JUG Lisbon Nov 2026',
      'MUG Lisbon x Java User Group',
      'Lisbon JUG, Java User Group Lisbon',
      'Java User Group Lisbon, user group',
      'Lisbon Python User Group',
      'Python UG',
      'GDG Lisbon',
      'Google Developer Group Lisboa',
      'Lisbon JUG is co-hosting the February meetup',
      'Lisbon JUG is not co-hosting the February meetup, only Python UG',
      'the venue for the February meetup',
    ],
  },
  {
    why: 'Platforms: their public hosts and links, and the senders the program must know by address (docs/platform-mail.md).',
    phrases: [
      'monday.com',
      'luma.com',
      'imap.gmail.com',
      'Google Calendar',
      'info@meetup.com',
      'info@email.meetup.com',
      'linkedin@em.linkedin.com',
      'noreply@luma-mail.com',
      'mug-lisbon@calendar.luma-mail.com',
      'mongodb@user.luma-mail.com',
      'notification@slack.com',
      'notifications@monday.com',
      'drive-shares-dm-noreply@google.com',
      'drive-shares-noreply@google.com',
      'forms-receipts-noreply@google.com',
      'http://www.w3.org/2000/svg',
      'https://www.google.com/url?q',
      'https://calendar.google.com/calendar/event',
      'https://support.google.com/calendar/answer/37135#forwarding',
    ],
  },
  {
    why: 'What a platform prints on every message or invoice, to everyone.',
    phrases: [
      'Reply for email and view more details',
      'Your attendance is optional. Invitation from Google Calendar',
      'please join me as a host for',
      'new message in group conversation with',
      'Ponto de origem da viagem',
      'Ponto de destino da viagem',
      'Montante de IVA EUR 0',
      'Total da fatura EUR 11',
      'A taxa de serviço cobrada pela Bolt aos Operadores TVDE numa base semanal',
    ],
  },
  {
    why: 'Said by anyone, in any mail.',
    phrases: [
      'let us know if you need',
      'let me know if you have',
      'thank you to everyone who came',
      '30 minutes before the event time',
      'within 7 days of the event',
      'within 7 days of your event',
      'form by the end of this week',
      'until the end of this week',
      'for the next event please make sure to fill out',
    ],
  },
  {
    why: "The program's own: its Gmail labels, its messages, its examples, and what its smoke tests stored.",
    phrases: [
      'mug-agents',
      'mug-maybe',
      'stopped at the per-message deadline of',
      'Event will start at 18:00',
      'Cancelled 2026-12-10 (was planning)',
      'Smoke test',
      '1 Bramble Lane, Sample City',
      'Cogwheel & Marmalade Ltd. (fictional)',
    ],
  },
  {
    why: 'Addresses on example.invalid: the anonymiser writes them, and they reach nobody.',
    phrases: /^person\d+@example\.invalid$/,
  },
];
