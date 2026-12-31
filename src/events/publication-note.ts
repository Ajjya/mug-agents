import type { PublishedOutput } from '../domain/event.schema.js';
import { mentions, MONTH_NAMES } from '../intake/note/event-match.js';
import { foldName } from './import-document.js';
import { utcToLocal } from './local-time.js';
import { activeTalks, speakerName, type RecordContext } from './record-view.js';

/**
 * "The February announcement is published, https://...": a post marked published from the phone. Read in CODE, no model:
 * one web address, a word for what it is, and a word that says it is out. Anything else is an ordinary note, and goes
 * where notes go. A sentence of this shape that does not name ONE output is asked about, and writes nothing.
 */

interface PublishedNote {
  url: string;
  /** `post` alone does not say which. */
  what: 'listing' | 'announcement' | 'thank_you_post' | 'post';
  /** The sentence without its address. */
  words: string;
}

const URL_RE = /https?:\/\/[^\s<>"]+/gi;
const OUT = /\b(?:published|posted|live|up|out|done|created|updated)\b/;
/** Not out yet, or not a statement. */
const NOT_OUT =
  /\b(?:not|never|cannot|will|won t|isn t|aren t|wasn t|hasn t|haven t|didn t|can t|when|once|if|before|until|should|must|to be|tomorrow|later|almost|ready|draft)\b|\?/;
/** Words that carry nothing: what is left without them, and without the event's and the speaker's names, is unknown. */
const FILLER = new Set(
  `the a an of for on at in to our my i we it its s is are was has have been be now just already today and with about
  post posts announcement announcements luma page listing event meetup talk speaker speakers linkedin link here
  published posted live up out done created updated ve re thank you thanks`.split(/\s+/),
);
/** As the name of the post, not as thanks: "the post is published, thank you" says nothing of a thank-you post. */
const THANK_YOU =
  /\b(?:thank ?you|thanks) posts?\b|\bthe (?:(?!posts?\b|is\b|was\b)\S+ ){0,3}thank ?you\b/;
/** More unknown words than this and the message says something else too: it is a note. */
const MAX_UNKNOWN = 2;

/** Lower case, no accents, everything but letters, digits and "?" a space. */
const plain = (s: string): string =>
  foldName(s)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}?]+/gu, ' ')
    .trim();

export function readPublishedNote(text: string): PublishedNote | undefined {
  const urls = text.match(URL_RE) ?? [];
  if (urls.length !== 1 || !urls[0]) return undefined;
  const url = urls[0].replace(/[).,;:!?\]]+$/, '');
  const words = text.replace(urls[0], ' ').trim();
  const w = plain(words);
  if (w.length > 160 || !OUT.test(w) || NOT_OUT.test(w)) return undefined;
  const what = /\b(?:luma|listing|event page)\b/.test(w)
    ? 'listing'
    : /\bannouncements?\b/.test(w)
      ? 'announcement'
      : THANK_YOU.test(w)
        ? 'thank_you_post'
        : /\bposts?\b/.test(w)
          ? 'post'
          : undefined;
  return what ? { url, what, words } : undefined;
}

export interface Target {
  eventId: string;
  output: PublishedOutput;
  speakerId?: string;
}
type Resolved =
  | { kind: 'one'; target: Target }
  /** Of the shape, and not clear which: what to answer. */
  | { kind: 'ask'; why: string }
  /** It says something else as well: an ordinary note. */
  | { kind: 'note' };

/** Which output of which event. `contexts`: the events it can be about; `waiting`: what is produced and not published. */
export function resolvePublished(
  note: PublishedNote,
  contexts: readonly RecordContext[],
  waiting: readonly Target[],
): Resolved {
  const tokens = plain(note.words).split(' ');
  const months = MONTH_NAMES.map((m) => m.toLowerCase());
  const monthOf = (t: string): number =>
    months.findIndex((m) => t === m || (t === m.slice(0, 3) && t !== 'may'));
  const saidMonths = tokens.map(monthOf).filter((i) => i >= 0);
  const known = new Set<string>();

  const scored = contexts.map((ctx) => {
    const e = ctx.event;
    const names = [
      e.title,
      ...(e.aliases ?? []),
      ...(ctx.venue ? [ctx.venue.name, ...(ctx.venue.aliases ?? [])] : []),
      ...ctx.coHosts.flatMap((o) => [o.name, ...(o.aliases ?? [])]),
      ...activeTalks(ctx).map((t) => speakerName(ctx, t.speakerId)),
    ];
    const own = new Set(names.flatMap((n) => plain(n).split(' ')).filter((t) => t.length >= 3));
    let score = 0;
    for (const t of tokens)
      if (own.has(t) && !FILLER.has(t)) {
        known.add(t);
        score++;
      }
    for (const n of names) if (mentions(note.words, n)) score += 2;
    const day = e.date ? utcToLocal(e.date, ctx.timeZone).day : undefined;
    const inMonth = day !== undefined && saidMonths.includes(Number(day.slice(5, 7)) - 1);
    if (inMonth) score += 2;
    return { ctx, score, excluded: saidMonths.length > 0 && !inMonth };
  });
  const unknown = tokens.filter(
    (t) => t !== '' && !FILLER.has(t) && !known.has(t) && monthOf(t) < 0 && !/^\d+$/.test(t),
  );
  if (unknown.length > MAX_UNKNOWN) return { kind: 'note' };

  const ask = (why: string): Resolved => ({ kind: 'ask', why });
  const possible = scored.filter((x) => !x.excluded);
  const thanks = note.what === 'thank_you_post';
  if (possible.length === 0)
    return ask(`I know no ${thanks ? 'past' : 'upcoming'} event it could be about.`);
  if (unknown.length > 0) return ask(`I do not know "${unknown.join(' ')}".`);
  const best = Math.max(...possible.map((x) => x.score));
  const tied = possible.filter((x) => x.score === best);
  // Of several past events, the one whose thank-you waits to be published.
  const waits = thanks
    ? tied.filter((x) =>
        waiting.some((w) => w.output === 'thank_you_post' && w.eventId === x.ctx.event._id),
      )
    : [];
  const top = waits.length === 1 ? waits : tied;
  const ctx = top[0]?.ctx;
  if (!ctx || top.length > 1)
    return ask(`Which event? ${top.map((x) => x.ctx.event.title).join(', or ')}?`);
  const eventId = ctx.event._id;
  if (note.what === 'listing' || note.what === 'thank_you_post')
    return { kind: 'one', target: { eventId, output: note.what } };

  // A speaker named, in full or by a first name only one of them has: their post, also when it is called an announcement.
  const talks = activeTalks(ctx).map((t) => ({
    id: t.speakerId,
    name: speakerName(ctx, t.speakerId),
  }));
  const full = talks.filter((t) => mentions(note.words, t.name));
  const named =
    full.length > 0
      ? full
      : talks.filter((t) => {
          const first = plain(t.name).split(' ')[0] ?? '';
          return first.length >= 2 && tokens.includes(first);
        });
  if (named.length > 1) return ask(`Whose post? ${named.map((t) => t.name).join(', or ')}?`);
  if (named[0])
    return { kind: 'one', target: { eventId, output: 'speaker_post', speakerId: named[0].id } };
  if (note.what === 'announcement')
    return { kind: 'one', target: { eventId, output: 'announcement' } };
  const posts = waiting.filter((t) => t.eventId === eventId && t.output !== 'listing');
  if (posts.length === 1 && posts[0]) return { kind: 'one', target: posts[0] };
  return ask(
    `Which post of ${ctx.event.title}? Say "announcement", "thank-you", or the speaker's name.`,
  );
}
