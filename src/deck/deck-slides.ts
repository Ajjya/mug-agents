import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import type { ImageSource } from '../domain/event.schema.js';
import { activeTalks, isConfirmed, type RecordContext } from '../events/record-view.js';
import { assertGitIgnored } from '../privacy/git-ignored.js';
import {
  deckPlan,
  movedFacts,
  printedFacts,
  type DeckPlan,
  type Moved,
  type PrintedFact,
} from './deck-plan.js';
import {
  DECK,
  DeckService,
  findFolder,
  folderPrefix,
  readState,
  sha,
  type BuiltSlide,
} from './deck.service.js';
import { DeckError, DeckTool, type DeckConfig, type DrawnPage } from './deck-tool.js';

/**
 * The slide images of an event, for a post. They are made when they are asked for, from deck.pptx as it is at that moment,
 * so a slide edited by hand is what the picture shows. Nothing makes them ahead of time.
 *
 * They are kept under private/deck/slides/, in a folder named after the checksum of the deck they were drawn from: a deck
 * that has changed has another folder, so an image can never be older than its deck. The deck is only read, and nothing
 * is written beside it.
 */

export interface SlideImage {
  /** "03-talk-1-ana-ferreira.png". */
  name: string;
  /** Absolute. */
  path: string;
  /**
   * False: it is not one to publish. Something on the slide is missing (NOT-READY in its name); or, looked at in the record
   * at every call, it has a speaker who is not confirmed now, or shows what the record no longer says.
   */
  ready: boolean;
  /** Why it is not, and what to do. */
  why?: string;
  /** What the record puts on it now. Absent: nothing, or it is not a slide of the build. */
  shows?: { key: string; facts: PrintedFact[] };
}

/** The deck the images were drawn from. `by`: as a build left it, or changed (or made) by hand. */
export interface DeckSource {
  sha256: string;
  modifiedAt: string;
  by: 'build' | 'hand';
}

export interface EventSlides {
  images: SlideImage[];
  /** Why there is none, or why they cannot be made, and what to do. Null when there are. */
  problem: string | null;
  deck: DeckSource | null;
}

interface DrawnImage {
  name: string;
  sha256: string;
  /** The built slides it may be, by their place: one, or, for a slide that is not recognised, all that are not found. */
  of: number[];
  recognised: boolean;
  words: string[];
}
/** Beside the images of one deck: which deck, and each image's own checksum. */
interface Drawn {
  deck: DeckSource;
  images: DrawnImage[];
}
const DRAWN = 'drawn.json';
const SLIDES_DIR = join('private', 'deck', 'slides');
/** How many decks' images are kept for an event: a chat may still be using those of the one before. */
const KEPT = 2;

const hashOf = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

/** The event's deck.pptx, links resolved; or the sentence that says why there is none. */
function findDeck(
  ctx: RecordContext,
  /** DECK_OUTPUT_DIR: relative to the repository unless absolute. */
  outputDir: string,
  root: string,
): { path: string; place: string } | { problem: string } {
  const e = ctx.event;
  if (!e.date) return { problem: 'The event has no date, so it has no deck.' };
  const assets = outputDir.startsWith('/') ? outputDir : join(root, outputDir);
  if (!existsSync(assets))
    return {
      problem: 'The assets folder is not there, or this program may not see it (DECK_OUTPUT_DIR).',
    };
  const real = realpathSync(assets);
  const prefix = folderPrefix(e.date, ctx.timeZone);
  const folder = findFolder(real, prefix);
  const path = folder === undefined ? undefined : join(folder, DECK);
  if (path === undefined || !existsSync(path))
    return {
      problem: `No slides: this event has no deck. To make it: npm run deck -- build ${e._id}`,
    };
  if (!realpathSync(path).startsWith(real + sep))
    return { problem: 'The deck leads outside the assets folder: not read.' };
  return { path, place: join(real, prefix) };
}

/** Undefined for what is no failure of the program: a refusal in words, or a folder macOS keeps from it. */
function inWords(err: unknown): string | undefined {
  if (err instanceof DeckError) return err.message;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EPERM' || code === 'EACCES'
    ? 'The assets folder cannot be read: macOS has not given this program access to it.'
    : undefined;
}

/**
 * Which built slide each drawn one is, by the words that only that slide has: an editor renumbers slides, and a slide can
 * be moved, added or taken out. It is the same one while it has at least half of them.
 */
export function matchSlides(
  built: readonly BuiltSlide[],
  drawn: readonly DrawnPage[],
): (BuiltSlide | undefined)[] {
  const own = built.map((b) => {
    const others = new Set(built.filter((x) => x !== b).flatMap((x) => x.words));
    const only = b.words.filter((w) => !others.has(w));
    return [...new Set(only.length > 0 ? only : b.words)];
  });
  const scores = built
    .flatMap((_, b) =>
      drawn.map((d, at) => {
        const words = own[b] ?? [];
        const shared = words.filter((w) => d.words.includes(w)).length;
        return { b, at, score: words.length === 0 ? 0 : shared / words.length };
      }),
    )
    .filter((x) => x.score >= 0.5)
    // Two that fit as well: the one in its old place.
    .sort((x, y) => y.score - x.score || Math.abs(x.b - x.at) - Math.abs(y.b - y.at));
  const out = drawn.map((): BuiltSlide | undefined => undefined);
  const used = new Set<number>();
  const placed = new Set<number>();
  for (const { b, at } of scores) {
    if (used.has(b) || placed.has(at)) continue;
    used.add(b);
    placed.add(at);
    out[at] = built[b];
  }
  return out;
}

/** What each image is called, and which built slide it is. */
function named(
  drawn: readonly DrawnPage[],
  built: readonly BuiltSlide[],
  by: DeckSource['by'],
): Omit<DrawnImage, 'sha256'>[] {
  if (by === 'build' && drawn.length !== built.length)
    throw new DeckError(
      `The deck has ${String(built.length)} slides and ${String(drawn.length)} were drawn: no image was made.`,
    );
  const which = by === 'build' ? [...built] : matchSlides(built, drawn);
  const lost = built.flatMap((b, i) => (which.includes(b) ? [] : [i]));
  return drawn.map(({ words }, i) => {
    const slide = which[i];
    // One that lacked something and is not recognised any more may be any of the ones that are not.
    const ready = slide ? slide.ready : lost.every((x) => built[x]?.ready);
    return {
      name: `${String(i + 1).padStart(2, '0')}-${slide?.name ?? 'your-slide'}${ready ? '' : '-NOT-READY'}.png`,
      of: slide ? [built.indexOf(slide)] : lost,
      recognised: slide !== undefined,
      words,
    };
  });
}

// ---- may it be published, by the record as it is now ----

const asWords = (s: string): string =>
  ` ${(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ')} `;

/** Whether a slide's text still has the old value. One value may be inside the other: "Rua 1", "Rua 1, Lisboa". */
function showsOld(text: string, m: Moved): boolean {
  if (m.was === null) return false;
  const was = asWords(m.was);
  if (m.now === null) return text.includes(was);
  const now = asWords(m.now);
  return was.includes(now) ? text.includes(was) : text.replaceAll(now, ' ').includes(was);
}

/** Why an image may not be published. Undefined: it may. */
function whyNot(
  ctx: RecordContext,
  plan: DeckPlan,
  image: DrawnImage,
  built: readonly BuiltSlide[],
  by: DeckSource['by'],
): string | undefined {
  const id = ctx.event._id;
  const again = `Build the deck again: npm run deck -- build ${id}`;
  const slides = image.of.flatMap((i) => built[i] ?? []);
  if (slides.some((s) => !s.ready))
    return by === 'build'
      ? 'something on it is missing.'
      : 'something on it was missing when the deck was built, and what was added by hand is not seen here. If it is complete now, the organiser hands it over with npm run event -- handover --image.';
  if (slides.some((s) => !s.speakerIds.every((x) => confirmedNow(ctx, x))))
    return by === 'build'
      ? `it has a speaker who is not confirmed for this event now. ${again}`
      : 'it was built with a speaker who is not confirmed for this event now, and the deck has been edited by hand since, so no build changes it. The organiser decides what becomes of the slide.';

  // A slide nobody recognises can show an old time as well as any other: it is asked about all of them.
  const moved = (image.recognised ? slides : built).flatMap((s) =>
    movedFacts(s.facts, printedFacts(plan, s.key)),
  );
  const text = asWords(image.words.join(' '));
  const wrong =
    by === 'build'
      ? moved
      : moved.filter((m) =>
          // The build does not touch a deck edited by hand, so the new time may have been put there by hand too: the words on
          // the slide say. A picture says nothing.
          !image.recognised
            ? !m.picture && showsOld(text, m)
            : m.picture || showsOld(text, m) || (m.now !== null && !text.includes(asWords(m.now))),
        );
  if (wrong.length === 0) return undefined;
  const say = [
    ...new Set(
      wrong.map((m) =>
        m.picture
          ? `${m.label} (another file)`
          : `${m.label} (${m.was ?? 'nothing'} -> ${m.now ?? 'nothing'})`,
      ),
    ),
  ].join('; ');
  return by === 'build'
    ? `the record has changed since it was built: ${say}. ${again}`
    : `the record has changed since the deck was built, and the slide does not show it: ${say}. The deck has been edited by hand, so no build changes it: the organiser corrects the slide, or, if it is right as it is, hands it over with npm run event -- handover --image.`;
}
const confirmedNow = (ctx: RecordContext, id: string): boolean =>
  activeTalks(ctx).some(
    (t) => t.speakerId.toLowerCase() === id.toLowerCase() && isConfirmed(ctx, t),
  );

/** What drawn.json holds. In the folder's name: a page still running older code must not leave one that this cannot read. */
const FORMAT = 2;

/** Being drawn now, by the folder it goes to: two who ask at once wait for one LibreOffice. */
const drawing = new Map<string, Promise<void>>();

export async function eventSlides(
  ctx: RecordContext,
  config: DeckConfig,
  root: string,
  tool: Pick<DeckTool, 'render'> = new DeckTool(config, root),
  service: Pick<DeckService, 'proof'> = new DeckService(config, root),
): Promise<EventSlides> {
  const none = (problem: string): EventSlides => ({ images: [], problem, deck: null });
  try {
    const found = findDeck(ctx, config.DECK_OUTPUT_DIR, root);
    if ('problem' in found) return none(found.problem);
    const id = ctx.event._id;
    const before = statSync(found.path);
    const data = readFileSync(found.path);
    const after = statSync(found.path);
    if (before.mtimeMs !== after.mtimeMs || before.size !== after.size)
      return none('The deck is being saved at this moment: ask again.');
    const known = readState(root, id).folders[found.place];
    const sha256 = hashOf(data);
    const by = known?.files[DECK] === sha256 ? 'build' : 'hand';
    if (by === 'hand' && known?.writing)
      return none(
        `The deck is being built, or a build was stopped halfway. Ask again in a minute; if it stays so: npm run deck -- build ${id}`,
      );
    // Of a build that did not say which slide lacks something: nothing here can be called ready.
    // `facts` was added last: a build of before that has slides without it.
    if (
      known?.files[DECK] !== undefined &&
      !known.slides?.every((s) => (s as Partial<BuiltSlide>).facts !== undefined)
    )
      return none(
        `This deck was built before its slides were recorded, so which are ready is not known. Build it again: npm run deck -- build ${id}`,
      );
    const built = known?.slides ?? [];
    const deck: DeckSource = { sha256, modifiedAt: after.mtime.toISOString(), by };

    const home = join(root, SLIDES_DIR, id);
    const dir = join(
      home,
      `${sha256.slice(0, 16)}-${hashOf(JSON.stringify([FORMAT, by, built])).slice(0, 8)}`,
    );
    if (!existsSync(join(dir, DRAWN))) {
      let run = drawing.get(dir);
      if (!run) {
        run = draw(data, deck, built, home, dir, root, tool, service).finally(() =>
          drawing.delete(dir),
        );
        drawing.set(dir, run);
      }
      await run;
    }
    const { images } = JSON.parse(readFileSync(join(dir, DRAWN), 'utf8')) as Drawn;
    const plan = deckPlan(ctx);
    return {
      images: images.map((image) => {
        const why = whyNot(ctx, plan, image, built, by);
        const key = image.recognised ? built[image.of[0] ?? -1]?.key : undefined;
        const facts = key === undefined ? [] : printedFacts(plan, key);
        return {
          name: image.name,
          path: join(dir, image.name),
          ready: why === undefined,
          ...(why ? { why } : {}),
          ...(key !== undefined && facts.length > 0 ? { shows: { key, facts } } : {}),
        };
      }),
      problem: images.length > 0 ? null : 'The deck has no slides.',
      deck,
    };
  } catch (err) {
    const words = inWords(err);
    if (words === undefined) throw err;
    return none(words);
  }
}

/** Into a folder of its own, given its name when all of it is there: a run that stops leaves nothing to be found. */
async function draw(
  data: Buffer,
  deck: DeckSource,
  built: readonly BuiltSlide[],
  home: string,
  dir: string,
  root: string,
  tool: Pick<DeckTool, 'render'>,
  service: Pick<DeckService, 'proof'>,
): Promise<void> {
  assertGitIgnored(home, { cwd: root, directory: true });
  const proof = await service.proof();
  if (!proof.ok)
    throw new DeckError(
      `No images: LibreOffice does not draw the kit's fonts as measured.\n${proof.lines.map((l) => `  ${l}`).join('\n')}`,
    );
  mkdirSync(home, { recursive: true });
  const work = mkdtempSync(join(home, 'work-'));
  try {
    // The bytes that were hashed, not the file again: it may have been saved since.
    const copy = join(work, DECK);
    const out = join(work, 'out');
    writeFileSync(copy, data);
    mkdirSync(out);
    const drawn = await tool.render(copy, out);
    const names = named(drawn, built, deck.by);
    const images = drawn.map((d, i) => {
      const name = names[i] ?? { name: d.file, of: [], recognised: false, words: d.words };
      renameSync(join(out, d.file), join(out, name.name));
      return { ...name, sha256: sha(join(out, name.name)) };
    });
    writeFileSync(join(out, DRAWN), JSON.stringify({ deck, images } satisfies Drawn, null, 2));
    try {
      renameSync(out, dir);
    } catch (err) {
      // Another program drew the same deck meanwhile.
      if (!existsSync(join(dir, DRAWN))) throw err;
    }
    const older = readdirSync(home)
      .filter((n) => !n.startsWith('work-') && join(home, n) !== dir)
      .sort((a, b) => statSync(join(home, b)).mtimeMs - statSync(join(home, a)).mtimeMs);
    for (const n of older.slice(KEPT - 1)) rmSync(join(home, n), { recursive: true, force: true });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** What a handover keeps of where its image came from. */
export const imageSource = (deck: DeckSource, slide: string): ImageSource => ({
  slide,
  deckSha256: deck.sha256,
  deckModifiedAt: deck.modifiedAt,
  deckBy: deck.by,
});

/** The same for a file given by its path: known when it is an image made here, as it was made. */
export function sourceOfImage(path: string, root: string): ImageSource | undefined {
  const home = join(root, SLIDES_DIR);
  if (!existsSync(path) || !existsSync(home)) return undefined;
  const real = realpathSync(path);
  const drawn = join(dirname(real), DRAWN);
  if (!real.startsWith(realpathSync(home) + sep) || !existsSync(drawn)) return undefined;
  const { deck, images } = JSON.parse(readFileSync(drawn, 'utf8')) as Drawn;
  const image = images.find((i) => i.name === basename(real));
  return image && lstatSync(real).isFile() && sha(real) === image.sha256
    ? imageSource(deck, image.name)
    : undefined;
}

// ---- the deck now, for the record to say if it has moved on ----

/** A deck is tens of megabytes: read again only when the file is another one. */
const hashes = new Map<string, { stamp: string; sha256: string }>();

/** The deck as it is now. Null: there is none. Undefined: it cannot be read, so nothing is said about it. */
export function deckNow(
  ctx: RecordContext,
  outputDir: string,
  root: string,
): { sha256: string; modifiedAt: string } | null | undefined {
  try {
    const assets = outputDir.startsWith('/') ? outputDir : join(root, outputDir);
    // A drive that is not mounted is no deck deleted.
    if (!existsSync(assets)) return undefined;
    const found = findDeck(ctx, outputDir, root);
    if ('problem' in found) return null;
    const st = statSync(found.path);
    const stamp = `${String(st.ino)} ${String(st.mtimeMs)} ${String(st.size)}`;
    const seen = hashes.get(found.path);
    const sha256 = seen?.stamp === stamp ? seen.sha256 : sha(found.path);
    hashes.set(found.path, { stamp, sha256 });
    return { sha256, modifiedAt: st.mtime.toISOString() };
  } catch (err) {
    if (inWords(err) === undefined) throw err;
    return undefined;
  }
}
