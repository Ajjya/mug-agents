import { foldForName } from '../domain/event-identity.js';
import type { DocParagraph } from './docx.js';
import type { RunOfShowKind } from '../domain/event.schema.js';

/**
 * M5 §5.1a: the organiser's event document, read in CODE. Deterministic and model-free by construction: this module
 * imports nothing that can reach a model, and test/unit/event-model-boundary.test.ts holds it to that.
 *
 * It does not decide anything. It finds values and the exact text each came from; the caller turns them into
 * proposals that the organiser confirms one by one. Every string value is a verbatim span of one line of the document
 * (a few have one trailing full stop dropped, which keeps them spans). Every line the parser could not place is
 * returned in `unplaced`: that list is the real output, because a line with nowhere to go is a field the schema lacks.
 */

/** Where a value came from: the paragraph (0-based) and the exact line it is a span of. */
export interface Source {
  paragraph: number;
  line: string;
}

export interface Found<T> {
  value: T;
  source: Source;
}

/** A value assembled from several lines (an abstract over three paragraphs): each piece is a span of its own line. */
export interface FoundText {
  value: string;
  sources: Source[];
}

export interface DocSpeaker {
  /** As the document writes it, in the first place it appears. */
  name: Found<string>;
  /** The listing's "Name – role" line. */
  affiliation?: Found<string>;
  /** Every way the document writes the talk's title. More than one distinct value is a conflict, never resolved here. */
  titles: Found<string>[];
  language?: Found<string>;
  abstract?: FoundText;
  aboutTheAuthor?: FoundText;
  linkedin?: Found<string>;
  durationMinutes?: Found<number>;
  /** Has a "Speaker:" block of its own (a talk), or only a line in the confirmed list. */
  hasBlock: boolean;
}

export interface DocRunOfShowItem {
  kind: RunOfShowKind;
  /** For `speaker` segments: the name as the run of show writes it (it may be misspelt: the caller matches it). */
  speakerName?: string;
  /** Who runs it, as written. */
  runByName: string;
  source: Source;
}

export interface DocDate {
  day: number;
  month: number;
  /** Only when the document states one. */
  year?: number;
  source: Source;
}

export interface ParsedEventDocument {
  listing: {
    headline?: Found<string>;
    description?: FoundText;
    outro?: FoundText;
    free?: Found<boolean>;
    foodProvided?: Found<boolean>;
    registrationRestricted?: Found<boolean>;
    registrationNotice?: Found<string>;
    registrationUrl?: Found<string>;
    speakerFormUrl?: Found<string>;
    communityPageUrl?: Found<string>;
  };
  date?: DocDate;
  startTime?: Found<string>;
  endTime?: Found<string>;
  venueName?: Found<string>;
  venueAddress?: Found<string>;
  city?: Found<string>;
  speakers: DocSpeaker[];
  runOfShow: DocRunOfShowItem[];
  /** Headings, separators and labels: read and recognised, carrying no value. */
  structure: Source[];
  /** Lines with nowhere to go, with why. */
  unplaced: (Source & { reason: string })[];
}

interface Line {
  paragraph: number;
  text: string;
  listItem: boolean;
  heading: boolean;
}

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
  // Portuguese, as the organiser sometimes writes the date
  fev: 2,
  abr: 4,
  mai: 5,
  ago: 8,
  set: 9,
  out: 10,
  dez: 12,
};

/** Accents off, lower case, runs of whitespace one space. For MATCHING names, never for stored values. */
/** Accents and case folded, whitespace collapsed: the one definition is the domain's (foldForName). */
export const foldName = foldForName;

const dropFinalStop = (s: string): string => s.replace(/\.$/, '').trim();
/** A leading emoji or symbol ("📍Location:") is decoration, not text. */
const undecorate = (s: string): string => s.replace(/^[^\p{L}\p{N}#*-]+/u, '').trim();

const URL_RE = /https?:\/\/[^\s<>"')]+/;
const LABELS = [
  'Language',
  'Title',
  'Abstract',
  'About the author',
  'LinkedIn',
  'Duration',
] as const;
type Label = (typeof LABELS)[number];
const LABEL_RE = new RegExp(`^(${LABELS.join('|')})\\s*:\\s*(.*)$`, 'i');

function segmentKind(text: string): RunOfShowKind | undefined {
  const t = text.toLowerCase();
  if (/(обьявлени|объявлени|announc)/.test(t) && /(кахут|kahoot|quiz)/.test(t))
    return 'quiz_announce';
  if (/(кахут|kahoot|quiz)/.test(t)) return 'quiz';
  if (/(открыти|opening|welcome)/.test(t)) return 'opening';
  if (/(завершени|closing|\bclose\b)/.test(t)) return 'closing';
  if (/(хост|\bhost)/.test(t)) return 'host_talk';
  if (/(спикер|speaker)/.test(t)) return 'speaker';
  return undefined;
}

export function parseEventDocument(paragraphs: readonly DocParagraph[]): ParsedEventDocument {
  const lines: Line[] = [];
  for (const p of paragraphs) {
    for (const raw of p.text.split('\n')) {
      const text = raw.trim();
      if (text === '') continue;
      lines.push({
        paragraph: p.index,
        text,
        listItem: p.listItem,
        heading: /^Heading/i.test(p.style ?? '') || /^Title$/i.test(p.style ?? ''),
      });
    }
  }

  const out: ParsedEventDocument = {
    listing: {},
    speakers: [],
    runOfShow: [],
    structure: [],
    unplaced: [],
  };
  const src = (l: Line): Source => ({ paragraph: l.paragraph, line: l.text });
  const unplaced = (l: Line, reason: string): void => {
    out.unplaced.push({ ...src(l), reason });
  };
  const speakerByName = (name: string): DocSpeaker | undefined =>
    out.speakers.find((s) => foldName(s.name.value) === foldName(name));
  const addText = (cur: FoundText | undefined, l: Line, piece: string): FoundText => {
    if (!cur) return { value: piece, sources: [src(l)] };
    const last = cur.sources[cur.sources.length - 1];
    const sep = last && last.paragraph === l.paragraph ? '\n' : '\n\n';
    return { value: `${cur.value}${sep}${piece}`, sources: [...cur.sources, src(l)] };
  };

  type Section = 'top' | 'description' | 'speakers' | 'details' | 'after' | 'block' | 'runOfShow';
  let section: Section = 'top';
  let lastListed: DocSpeaker | undefined;
  let block: DocSpeaker | undefined;
  let label: Label | undefined;

  const setLabelled = (s: DocSpeaker, which: Label, value: string, l: Line): void => {
    if (value === '') return;
    switch (which) {
      case 'Language':
        s.language = { value, source: src(l) };
        return;
      case 'Title':
        s.titles.push({ value, source: src(l) });
        return;
      case 'Abstract':
        s.abstract = addText(s.abstract, l, value);
        return;
      case 'About the author':
        s.aboutTheAuthor = addText(s.aboutTheAuthor, l, value);
        return;
      case 'LinkedIn': {
        const url = URL_RE.exec(value)?.[0];
        if (url) s.linkedin = { value: url, source: src(l) };
        else unplaced(l, 'a LinkedIn label with no URL');
        return;
      }
      case 'Duration': {
        const n = /(\d+)\s*(?:min|minutes|m)\b/i.exec(value);
        if (n?.[1]) s.durationMinutes = { value: Number(n[1]), source: src(l) };
        else unplaced(l, 'a duration that is not a number of minutes');
        return;
      }
    }
  };

  for (const l of lines) {
    const t = l.text;
    const bare = undecorate(t);

    // ---- section starts, recognised anywhere ----
    if (/^(план выступления|run of show|agenda)\s*:?$/i.test(bare)) {
      section = 'runOfShow';
      block = undefined;
      out.structure.push(src(l));
      continue;
    }
    if (/^-{3,}$/.test(t) || /^\*{3}$/.test(t)) {
      out.structure.push(src(l));
      if (/^\*{3}$/.test(t)) block = undefined;
      continue;
    }
    const speakerHead = /^Speaker:\s*(.+)$/i.exec(t);
    if (speakerHead?.[1] && section !== 'runOfShow') {
      section = 'block';
      label = undefined;
      const head = speakerHead[1].trim();
      const comma = head.indexOf(',');
      const name = comma > 0 ? head.slice(0, comma).trim() : head;
      const titleInHead = comma > 0 ? head.slice(comma + 1).trim() : undefined;
      block = speakerByName(name);
      if (!block) {
        block = { name: { value: name, source: src(l) }, titles: [], hasBlock: true };
        out.speakers.push(block);
      }
      block.hasBlock = true;
      if (titleInHead) block.titles.push({ value: titleInHead, source: src(l) });
      continue;
    }

    switch (section) {
      case 'top':
      case 'description': {
        if (l.heading) {
          out.structure.push(src(l));
          continue;
        }
        if (/confirmed speakers\s*:?$/i.test(bare)) {
          section = 'speakers';
          out.structure.push(src(l));
          continue;
        }
        const h = /^#{1,6}\s+(.+)$/.exec(t);
        if (h?.[1] && !out.listing.headline) {
          out.listing.headline = { value: h[1].trim(), source: src(l) };
          section = 'description';
          continue;
        }
        out.listing.description = addText(out.listing.description, l, t);
        section = 'description';
        continue;
      }
      case 'speakers': {
        if (/event details\s*:?$/i.test(bare)) {
          section = 'details';
          out.structure.push(src(l));
          continue;
        }
        const topic = /^(?:Presentation )?Topic:\s*(.+)$/i.exec(t);
        if (topic?.[1]) {
          if (lastListed)
            lastListed.titles.push({ value: dropFinalStop(topic[1]), source: src(l) });
          else unplaced(l, 'a talk title before any speaker');
          continue;
        }
        if (l.listItem) {
          const dash = /^(.+?)\s+[–—-]\s+(.+)$/.exec(t);
          const name = (dash?.[1] ?? t).trim();
          lastListed = speakerByName(name) ?? {
            name: { value: name, source: src(l) },
            titles: [],
            hasBlock: false,
          };
          if (!out.speakers.includes(lastListed)) out.speakers.push(lastListed);
          if (dash?.[2]) lastListed.affiliation = { value: dropFinalStop(dash[2]), source: src(l) };
          continue;
        }
        unplaced(
          l,
          'text in the confirmed-speakers list that is neither a speaker nor a talk title',
        );
        continue;
      }
      case 'details':
      case 'after': {
        const date = /^(?:Data|Date)\s*:\s*(.+)$/i.exec(bare);
        if (date?.[1]) {
          const m =
            /(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+|de\s+)?([A-Za-zÀ-ÿ]+)(?:\s+(\d{4}))?/.exec(
              date[1],
            );
          const month = m?.[2] ? MONTHS[m[2].slice(0, 3).toLowerCase()] : undefined;
          if (m?.[1] && month) {
            out.date = {
              day: Number(m[1]),
              month,
              ...(m[3] ? { year: Number(m[3]) } : {}),
              source: src(l),
            };
          } else unplaced(l, 'a date the parser could not read');
          continue;
        }
        const time = /^Time\s*:\s*(.+)$/i.exec(bare);
        if (time?.[1]) {
          const m = /(\d{1,2})(?:[h:](\d{2})?)\s*[-–]\s*(\d{1,2})(?:[h:](\d{2})?)/.exec(time[1]);
          if (m?.[1] && m[3]) {
            const hhmm = (h: string, mm?: string): string => `${h.padStart(2, '0')}:${mm ?? '00'}`;
            out.startTime = { value: hhmm(m[1], m[2]), source: src(l) };
            out.endTime = { value: hhmm(m[3], m[4]), source: src(l) };
          } else unplaced(l, 'a time the parser could not read');
          continue;
        }
        const loc = /^(?:Location|Venue|Local)\s*:\s*(.+)$/i.exec(bare);
        if (loc?.[1]) {
          const v = loc[1].trim();
          const comma = v.indexOf(',');
          if (comma > 0) {
            out.venueName = { value: v.slice(0, comma).trim(), source: src(l) };
            out.venueAddress = { value: v.slice(comma + 1).trim(), source: src(l) };
            const city = /\d{4}-\d{3}\s+([\p{L} ]+)$/u.exec(v)?.[1];
            if (city) out.city = { value: city.trim(), source: src(l) };
          } else out.venueName = { value: v, source: src(l) };
          continue;
        }
        if (/food\s*(?:&|and)\s*drinks?\s+provided/i.test(bare)) {
          out.listing.foodProvided = { value: true, source: src(l) };
          section = 'after';
          continue;
        }
        if (/only registered people/i.test(bare)) {
          out.listing.registrationRestricted = { value: true, source: src(l) };
          out.listing.registrationNotice = { value: t, source: src(l) };
          section = 'after';
          continue;
        }
        const url = URL_RE.exec(t)?.[0];
        if (url && /^LinkedIn\s*:/i.test(bare)) {
          out.listing.communityPageUrl = { value: url, source: src(l) };
          continue;
        }
        if (url && /speaker/i.test(t)) {
          out.listing.speakerFormUrl = { value: url, source: src(l) };
          continue;
        }
        if (url && /(regist|inscri|luma)/i.test(t)) {
          out.listing.registrationUrl = { value: url, source: src(l) };
          continue;
        }
        if (section === 'after') {
          if (/register now/i.test(t) && /\bfree\b/i.test(t))
            out.listing.free = { value: true, source: src(l) };
          out.listing.outro = addText(out.listing.outro, l, t);
          continue;
        }
        unplaced(l, 'a line in the event details the parser does not know');
        continue;
      }
      case 'block': {
        if (!block) {
          unplaced(l, 'text between speaker blocks');
          continue;
        }
        const lab = LABEL_RE.exec(t);
        if (lab?.[1]) {
          const which = LABELS.find((x) => x.toLowerCase() === lab[1]?.toLowerCase());
          if (which) {
            label = which;
            setLabelled(block, which, (lab[2] ?? '').trim(), l);
            continue;
          }
        }
        if (label === 'Abstract' || label === 'About the author') {
          setLabelled(block, label, t, l);
          continue;
        }
        unplaced(l, `text in ${block.name.value}'s block under no label`);
        continue;
      }
      case 'runOfShow': {
        const m = /^(\d+)\.?\s+(.+?)\s+[-–—]\s+(\S.*)$/.exec(t);
        const kind = m?.[2] ? segmentKind(m[2]) : undefined;
        if (!m?.[2] || !m[3] || !kind) {
          unplaced(l, 'a run-of-show line the parser could not read');
          continue;
        }
        const speakerName =
          kind === 'speaker' ? /(?:спикер|speaker)\s+(.+)$/i.exec(m[2])?.[1]?.trim() : undefined;
        out.runOfShow.push({
          kind,
          ...(speakerName ? { speakerName } : {}),
          runByName: m[3].trim(),
          source: src(l),
        });
        continue;
      }
    }
  }
  return out;
}

/** The distinct titles a speaker's talk is written with, exactly as written (case and commas count). */
export function distinctTitles(s: DocSpeaker): Found<string>[] {
  const seen = new Map<string, Found<string>>();
  for (const t of s.titles) if (!seen.has(t.value)) seen.set(t.value, t);
  return [...seen.values()];
}

/** Levenshtein distance, for matching a misspelt name in the run of show to one of the document's own speakers. */
export function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0] ?? 0;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j] ?? 0;
      prev[j] = Math.min(up + 1, (prev[j - 1] ?? 0) + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length] ?? 0;
}
