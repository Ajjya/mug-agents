import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { utcToLocal } from '../events/local-time.js';
import type { RecordContext } from '../events/record-view.js';
import { assertGitIgnored } from '../privacy/git-ignored.js';
import {
  deckPlan,
  printedFacts,
  type DeckPlan,
  type PlannedSlide,
  type PrintedFact,
} from './deck-plan.js';
import { DeckError, DeckTool, type DeckConfig, type SlideReport } from './deck-tool.js';

/**
 * M12: the event's folder under the assets root, rebuilt from the record. This owns deck.pptx and nothing else in it.
 * Every run starts from the pristine kit, so two runs of one record give the same file. It draws no image: those are made
 * when one is asked for, from the deck as it is then (deck-slides.ts).
 *
 * The folder is a cloud drive's, and a sync client is watching. A file that is there is written IN PLACE (writeInPlace):
 * put aside and renamed over, or deleted and made again, it can look like a deletion.
 *
 * It never writes over someone's work: the hash of the deck it wrote is kept, and one there that is not the one it
 * wrote (edited, or not its own) stops the run before anything is written. `overwrite` goes on, after keeping a copy.
 */

export interface SlideStatus {
  label: string;
  /** In the deck. A slide that is not lacks something it cannot be made without. */
  built: boolean;
  /** Each thing that is missing or does not fit. A slide with any must not be published. */
  blocked: string[];
  /** The ones of `blocked` that ask for a speaker's photo: the daily report says each once. */
  photos: { speakerId: string; line: string }[];
  /** What the slide is, photos aside: when this changes, a missing photo is asked for again. */
  facts: string;
  /** Everyone whose photo the slide has a place for. */
  speakerIds: string[];
}

interface DeckResult {
  folder: string;
  deck: string;
  slides: SlideStatus[];
  /** False when the deck there was already this one. */
  changed: boolean;
  /** Copies kept of what `overwrite` replaced. */
  kept: string[];
  notes: string[];
  /** File (relative to the folder) -> SHA-256: everything that must be there now. For readBack. */
  written: Record<string, string>;
  /** The deck, when an earlier run left it there and it was gone when this one started. It has been made again. */
  gone: string[];
}

export class HandEditedError extends DeckError {
  constructor(public readonly files: string[]) {
    super(
      [
        'Stopped, nothing written: these are not as the generator left them, so someone may have worked on them:',
        ...files.map((f) => `  ${f}`),
        'To keep that work, move or rename the file. To rebuild over it, run again with --overwrite (a copy is kept in private/deck/replaced/).',
      ].join('\n'),
    );
    this.name = 'HandEditedError';
  }
}

/** Two folders for one day: which one is the event's is not for this to guess. */
export class TwoFoldersError extends DeckError {
  constructor(prefix: string, folders: string[]) {
    super(
      [
        `Stopped, nothing written: two or more folders start with ${prefix}. Which one is the event's?`,
        ...folders.map((f) => `  ${f}`),
        'Keep one: move the files over, and rename or remove the other.',
      ].join('\n'),
    );
    this.name = 'TwoFoldersError';
  }
}

/** The one file a build makes. */
export const DECK = 'deck.pptx';

/** A slide as a build made it: what its image is called, whether something on it is missing, and the words on it. */
export interface BuiltSlide {
  name: string;
  ready: boolean;
  words: string[];
  /** Who is on it: a slide of someone who is not confirmed any more is not one to publish. */
  speakerIds: string[];
  key: string;
  /** What of the record is printed on it: it is not one to publish once the record says otherwise. */
  facts: PrintedFact[];
}

interface FolderState {
  /** The name this gave the folder, if it did: only a folder still called that is renamed. Never used to find it. */
  named?: string;
  /** File (relative to the folder) -> SHA-256 as written. */
  files: Record<string, string>;
  /** While a run writes: what it is writing. Still here at the next run, that one was stopped halfway. */
  writing?: Record<string, string>;
  /** The slides of the deck in `files`, in order. Absent: it was built before 2026-12-31. */
  slides?: BuiltSlide[];
}
interface State {
  /** `<assets root>/<YYYYMMDD>` -> what was written in the folder with that prefix. */
  folders: Record<string, FolderState>;
}

export const sha = (path: string): string =>
  createHash('sha256').update(readFileSync(path)).digest('hex');

/** What the builds of an event left, by folder. Reads only. */
export function readState(root: string, eventId: string): State {
  const file = join(root, 'private', 'deck', 'state', `${eventId}.json`);
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as State) : { folders: {} };
}

/** The same file with other contents: never replaced by another one, renamed or deleted, whatever is watching it. */
export function writeInPlace(from: string, to: string): void {
  const data = readFileSync(from);
  const fd = openSync(to, existsSync(to) ? 'r+' : 'wx');
  try {
    writeFileSync(fd, data);
    ftruncateSync(fd, data.length);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
const slug = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** "20270223": the start of the folder's name, and the only thing it is ever found by. */
export function folderPrefix(date: string, timeZone: string): string {
  return utcToLocal(date, timeZone).day.replaceAll('-', '');
}

/**
 * "20270223 MUG - partners - venue", from what the record holds now. A part it does not hold is left out, and an
 * organisation that is both co-host and venue is named once.
 */
export function folderName(ctx: RecordContext, prefix: string): string {
  const clean = (n: string): string =>
    n
      .replace(/[/\\:\p{Cc}]+/gu, '-')
      .replace(/\s+/g, ' ')
      .replace(/^[\s.]+|[\s.]+$/g, '');
  const partners = ctx.coHosts.map((o) => clean(o.name)).join(' & ');
  const venue = ctx.event.venue?.mode === 'virtual' ? 'Online' : clean(ctx.venue?.name ?? '');
  const own = ctx.coHosts.some((o) => o._id === ctx.venue?._id) ? '' : venue;
  return [`${prefix} MUG`, partners, own].filter((p) => p !== '').join(' - ');
}

/** The one folder whose name starts with the day. None: undefined. Two: stop and ask. */
export function findFolder(assets: string, prefix: string): string | undefined {
  const found = readdirSync(assets)
    .filter((n) => n.startsWith(prefix) && !/^\d/.test(n.slice(prefix.length)))
    .filter((n) => statSync(join(assets, n), { throwIfNoEntry: false })?.isDirectory())
    .sort();
  if (found.length > 1) throw new TwoFoldersError(prefix, found);
  return found[0] === undefined ? undefined : join(assets, found[0]);
}

/** What each slide lacks: what the record says, then what the tool measured. */
function slideStatuses(eventId: string, plan: DeckPlan, report: SlideReport[]): SlideStatus[] {
  const line = (p: { what: string; how?: string }): string =>
    `${p.what}${p.how ? `\n      ${p.how}` : ''}`;
  return plan.slides.map((s) => {
    const r = report.find((x) => x.key === s.key);
    const refused = r?.built === false;
    return {
      label: s.label,
      photos: (s.photos ?? []).map((p) => ({ speakerId: p.speakerId, line: line(p.ask) })),
      speakerIds: s.speakerIds ?? [],
      // Its own facts only: a time that lands is no news about a photo.
      facts: JSON.stringify([
        s.key,
        s.talk ? { ...s.talk, speakers: s.talk.speakers.map(({ photo: _p, ...x }) => x) } : null,
        s.needs.map((n) => n.short),
      ]),
      built: r?.built === true,
      blocked: [
        ...(r?.problems ?? []).map((p) =>
          (refused && s.talk) || p.startsWith('the event title:')
            ? `${p}\n      ${shortTitle(eventId, s)}`
            : p,
        ),
        ...[...s.needs, ...s.standIns].map(line),
      ],
    };
  });
}

function shortTitle(eventId: string, s: PlannedSlide): string {
  const field = s.speakerId ? `speakers.${s.speakerId}.displayTitle` : 'displayTitle';
  return `give a short display title (the full one stays for the post and Luma): npm run event -- set ${eventId} --field ${field} --value "..."`;
}

export class DeckService {
  constructor(
    private readonly config: DeckConfig,
    /** The repository root: private/ lives under it. */
    private readonly root: string = process.cwd(),
    private readonly tool: Pick<
      DeckTool,
      'fonts' | 'prove' | 'check' | 'build' | 'path'
    > = new DeckTool(config, root),
  ) {}

  /** What each slide lacks, measured, writing nothing. */
  async check(ctx: RecordContext): Promise<SlideStatus[]> {
    const plan = deckPlan(ctx);
    return slideStatuses(ctx.event._id, plan, await this.tool.check(plan));
  }

  async fonts(): Promise<string[]> {
    const dir = this.privateDir('fonts');
    return await this.tool.fonts(dir);
  }

  /** Whether LibreOffice draws the kit's fonts, measured. Kept until the kit, LibreOffice or the tool changes. */
  async proof(fresh = false): Promise<{ ok: boolean; lines: string[] }> {
    const soffice = this.tool.path('DECK_SOFFICE');
    if (!existsSync(soffice))
      return { ok: false, lines: [`LibreOffice is not at ${soffice} (DECK_SOFFICE).`] };
    const key = [
      this.config.DECK_KIT_SHA256,
      // The app's own version file changes with every update.
      ...[join(dirname(dirname(realpathSync(soffice))), 'Info.plist')].filter(existsSync).map(sha),
      ...['deck.py', 'mtx.py']
        .map((f) => join(this.root, 'tools', 'deck', f))
        .filter(existsSync)
        .map(sha),
    ].join(' ');
    const file = join(this.privateDir(), 'proof.json');
    if (!fresh && existsSync(file)) {
      const seen = JSON.parse(readFileSync(file, 'utf8')) as {
        key: string;
        ok: boolean;
        lines: string[];
      };
      if (seen.key === key && seen.ok) return seen;
    }
    const measured = await this.tool.prove();
    const lines = measured.map(
      (l) =>
        `${l.ok ? 'ok ' : 'NO '} ${l.font}, "${l.text}": ${String(l.computed)} pt computed, ${l.rendered === null ? 'not measurable' : `${String(l.rendered)} pt`} rendered`,
    );
    const out = { ok: measured.length > 0 && measured.every((l) => l.ok), lines };
    writeFileSync(file, JSON.stringify({ key, ...out }, null, 2));
    return out;
  }

  async build(
    ctx: RecordContext,
    opts: { out?: string; overwrite?: boolean } = {},
  ): Promise<DeckResult> {
    const e = ctx.event;
    if (e.phase === 'cancelled') throw new DeckError('This event is cancelled: it has no deck.');
    if (!e.date) throw new DeckError('The event has no date: no deck without one.');
    const plan = deckPlan(ctx);
    const assets = this.assetsRoot(opts.out);
    const prefix = folderPrefix(e.date, ctx.timeZone);
    const wanted = folderName(ctx, prefix);
    const existing = findFolder(assets, prefix);
    let folder = existing ?? join(assets, wanted);

    // The guard first: a run that would stop does no work.
    const stateFile = join(this.privateDir('state'), `${e._id}.json`);
    const state = readState(this.root, e._id);
    const place = join(assets, prefix);
    const known = state.folders[place] ?? { files: {} };
    const wrote = known.files;
    const there = (): string => join(folder, DECK);
    // A run stopped while it wrote: the deck is half written, not edited by hand. It is written again, and a copy of what
    // is there is kept, in case it was edited since.
    let interrupted = false;
    const halfway = known.writing?.[DECK];
    if (halfway !== undefined && existsSync(there())) {
      const now = sha(there());
      if (now === halfway) wrote[DECK] = now;
      interrupted = now !== wrote[DECK];
    }
    const gone = wrote[DECK] !== undefined && !existsSync(there()) ? [there()] : [];
    const stop = (): boolean => {
      const edited = existsSync(there()) && !interrupted && sha(there()) !== wrote[DECK];
      if (edited && !opts.overwrite) throw new HandEditedError([there()]);
      return edited;
    };
    stop();

    const work = mkdtempSync(join(this.privateDir('work'), 'run-'));
    try {
      const built = join(work, DECK);
      const report = await this.tool.build(plan, built);
      const slides = slideStatuses(e._id, plan, report);

      // Again, at the last moment: an edit made while this ran counts.
      const kept = stop() || interrupted ? [this.keepCopy(e._id, folder, DECK)] : [];
      const notes: string[] = [];
      // The record's names have landed or changed: the folder follows, if its name is still the one given here.
      const was = basename(folder).normalize('NFC');
      if (existing && was !== wanted.normalize('NFC')) {
        if (known.named?.normalize('NFC') === was) {
          this.inside(assets, folder);
          const to = join(assets, wanted);
          renameSync(folder, to);
          folder = to;
          notes.push(`Renamed the folder: it was "${was}".`);
        } else
          notes.push(`The folder keeps the name you gave it; the record would say "${wanted}".`);
      }
      if (basename(folder).normalize('NFC') === wanted.normalize('NFC')) known.named = wanted;
      mkdirSync(folder, { recursive: true });
      this.inside(assets, folder);
      const hash = sha(built);
      const changed = !existsSync(there()) || sha(there()) !== hash;
      const saveState = (): void => {
        state.folders[place] = known;
        writeFileSync(stateFile, JSON.stringify(state, null, 2));
      };
      known.writing = { [DECK]: hash };
      saveState();
      if (changed) writeInPlace(built, there());
      wrote[DECK] = hash;
      known.slides = report
        .filter((r) => r.built)
        .map((r) => ({ ...this.slideName(r, plan, slides), words: r.words ?? [] }));
      // The images that builds before 2026-12-31 left in slides/. They are of an older deck, and nothing would say so. One
      // that is not as it was written is somebody's, and stays.
      for (const name of Object.keys(wrote).filter((n) => n !== DECK)) {
        const p = join(folder, name);
        if (existsSync(p) && sha(p) !== wrote[name])
          notes.push(
            `${p} is not as it was made: it is left there, and is nobody's but yours now.`,
          );
        else rmSync(p, { force: true });
        Reflect.deleteProperty(wrote, name);
      }
      for (const other of Object.keys(state.folders)) {
        if (other === place || dirname(other) !== assets) continue;
        const left = readdirSync(assets).some(
          (n) => n.startsWith(basename(other)) && existsSync(join(assets, n, DECK)),
        );
        if (left)
          notes.push(
            `This event's date changed: an earlier deck is still in the folder that starts with ${basename(other)}.`,
          );
      }
      delete known.writing;
      saveState();
      return {
        folder,
        written: { [DECK]: hash },
        gone,
        deck: there(),
        slides,
        changed,
        kept,
        notes,
      };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  /** What a build wrote and is not there now, or not as it was written: read from the disk, never from the state. */
  readBack(r: Pick<DeckResult, 'folder' | 'written'>): string[] {
    return Object.entries(r.written).flatMap(([name, hash]) => {
      const path = join(r.folder, name);
      try {
        return sha(path) === hash ? [] : [`${path}: it is not as it was written`];
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        return [
          code === 'ENOENT'
            ? `${path}: it was written, and is not there`
            : `${path}: it was written, and cannot be read (${code ?? 'unknown error'})`,
        ];
      }
    });
  }

  /** "opening", "talk-1-ana-ferreira"; not ready while the kit's own text shows on it. */
  private slideName(
    r: SlideReport,
    plan: DeckPlan,
    slides: SlideStatus[],
  ): Omit<BuiltSlide, 'words'> {
    const at = plan.slides.findIndex((s) => s.key === r.key);
    const who = plan.slides[at]?.talk?.speakers.map((s) => slug(s.name)).join('-');
    return {
      name: `${r.key}${who ? `-${who}` : ''}`,
      ready: (slides[at]?.blocked.length ?? 0) === 0,
      speakerIds: plan.slides[at]?.speakerIds ?? [],
      key: r.key,
      facts: printedFacts(plan, r.key),
    };
  }

  /**
   * The assets root, links resolved. It is never created outside the repository: a missing one is a Drive that is not
   * mounted, and a folder made in its place would hide that.
   */
  private assetsRoot(out: string | undefined): string {
    const given = out ?? this.config.DECK_OUTPUT_DIR;
    const path = given.startsWith('/') ? given : join(this.root, given);
    if (path.startsWith(join(this.root, 'private') + sep)) {
      assertGitIgnored(path, { cwd: this.root, directory: true });
      mkdirSync(path, { recursive: true });
    }
    try {
      readdirSync(path);
    } catch (err) {
      const why = (err as NodeJS.ErrnoException).code;
      throw new DeckError(
        `The assets folder ${path} ${why === 'ENOENT' ? 'does not exist (is Google Drive running?)' : `cannot be read (${why ?? 'unknown error'}): this program may not have access to it`}. Nothing was written.`,
      );
    }
    const real = realpathSync(path);
    if (real === realpathSync(this.root) || real.startsWith(realpathSync(this.root) + sep))
      assertGitIgnored(real, { cwd: this.root, directory: true });
    return real;
  }

  /** Refused if it is a link that leads out of the assets root. */
  private inside(assets: string, dir: string): void {
    if (!realpathSync(dir).startsWith(assets + sep))
      throw new DeckError(
        `${dir} leads outside the assets root ${assets}: nothing was written there.`,
      );
  }

  private keepCopy(eventId: string, folder: string, name: string): string {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const to = join(this.privateDir('replaced'), `${eventId}-${stamp}-${basename(name)}`);
    copyFileSync(join(folder, name), to);
    return to;
  }

  private privateDir(name = ''): string {
    const dir = join(this.root, 'private', 'deck', name);
    assertGitIgnored(dir, { cwd: this.root, directory: true });
    mkdirSync(dir, { recursive: true });
    return dir;
  }
}

export function renderSlides(slides: SlideStatus[]): string[] {
  return slides.flatMap((s) => [
    `  ${s.label}: ${s.built ? (s.blocked.length > 0 ? 'made, NOT ready to publish; blocked on' : 'ready') : 'not made; blocked on'}`,
    ...s.blocked.map((b) => `    - ${b}`),
  ]);
}
