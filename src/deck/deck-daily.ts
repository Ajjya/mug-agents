import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertGitIgnored } from '../privacy/git-ignored.js';
import { blockedOn, isOver } from '../events/readiness.js';
import type { RecordContext } from '../events/record-view.js';
import { DeckError } from './deck-tool.js';
import {
  HandEditedError,
  renderSlides,
  TwoFoldersError,
  type DeckService,
  type SlideStatus,
} from './deck.service.js';

/** What the daily run has already asked, between runs: private/deck/state/asked.json. */
interface DeckMemory {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

export class DeckMemoryFile implements DeckMemory {
  private readonly path: string;
  constructor(root = process.cwd()) {
    const dir = join(root, 'private', 'deck', 'state');
    assertGitIgnored(dir, { cwd: root, directory: true });
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, 'asked.json');
  }
  private all(): Record<string, string> {
    return existsSync(this.path)
      ? (JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, string>)
      : {};
  }
  get(key: string): string | undefined {
    return this.all()[key];
  }
  set(key: string, value: string): void {
    writeFileSync(this.path, JSON.stringify({ ...this.all(), [key]: value }, null, 2));
  }
}

export interface DeckDay {
  lines: string[];
  /** A deck that could not be made, for a reason that is not a question. */
  failed: string[];
  /** How many decks raise a new question (edited by hand, two folders for one day): it is in `lines`, and told once. */
  asks: number;
}

/**
 * M12, the daily run's deck step: every upcoming event's deck is rebuilt from the record, and the report says what is
 * still blocked. A confirmed speaker's missing photo is reported ONCE, then not again until something about that slide
 * changes: the photo comes when the organiser sends it. Every rebuild uses the stored one.
 *
 * Nobody is watching when this writes to a cloud drive. So once all are written, and the drive has had time to act on it,
 * every file is read back: one that is not there blocks the deck, and fails the run. One that went later is found by the
 * next run, which says so and has made it again.
 */
export async function deckDay(
  contexts: RecordContext[],
  deck: Pick<DeckService, 'build' | 'readBack'>,
  memory: DeckMemory,
  now: Date,
  /** Before the files are read back. */
  settle: () => Promise<void> = () => Promise.resolve(),
): Promise<DeckDay> {
  const out: DeckDay = { lines: [], failed: [], asks: 0 };
  const built: { title: string; head: string; r: Awaited<ReturnType<DeckService['build']>> }[] = [];
  for (const ctx of contexts) {
    const e = ctx.event;
    if (e.phase === 'cancelled' || isOver(ctx, now)) continue;
    const head = `${e.title} (${e._id})`;
    if (!e.date) {
      out.lines.push(`${head}: no date, so no deck yet.`);
      continue;
    }
    // Not a failure: the deck waits for the file as it would for a date, and the morning says so.
    const files = (ctx.missingFiles ?? []).filter((f) => f.output === 'Event deck');
    if (files.length > 0) {
      out.lines.push(
        `${head}: the deck is blocked on ${blockedOn(files.map((f) => f.need))}`,
        ...files.map((f) => `  - ${f.need.what}`),
      );
      continue;
    }
    const asked = `deck-asked:${e._id}`;
    try {
      const r = await deck.build(ctx);
      out.lines.push(
        `${head}: ${r.changed ? 'rebuilt' : 'unchanged'}, ${r.folder}`,
        ...(r.noImages ? [`  ${r.noImages}`] : []),
        ...r.notes.map((n) => `  ${n}`),
        ...r.gone.map(
          (p) =>
            `  - ${p}: it was not there any more; it has been made again. If you did not delete it, something else did`,
        ),
        ...renderSlides(photosOnce(e._id, r.slides, memory)),
      );
      memory.set(asked, '');
      built.push({ title: e.title, head, r });
    } catch (err) {
      if (!(err instanceof DeckError)) throw err;
      out.lines.push(`${head}: NOT rebuilt. ${err.message}`);
      if (err instanceof HandEditedError || err instanceof TwoFoldersError) {
        if (memory.get(asked) !== err.message) {
          out.asks++;
          memory.set(asked, err.message);
        }
      } else out.failed.push(`${e.title}: ${err.message}`);
    }
  }
  if (built.length > 0) await settle();
  for (const { title, head, r } of built) {
    const lost = deck.readBack(r);
    if (lost.length === 0) continue;
    const what = `the deck is blocked on ${lost.length === 1 ? 'a file that is' : `${String(lost.length)} files that are`} not there after the run wrote ${lost.length === 1 ? 'it' : 'them'}`;
    out.lines.push(`${head}: ${what}`, ...lost.map((l) => `  - ${l}`));
    out.failed.push(`${title}: ${what}`);
  }
  if (out.lines.length === 0) out.lines.push('No upcoming event.');
  return out;
}

/** The slides to report: a photo already asked for is left out, and a slide that lacks only that with it. */
function photosOnce(eventId: string, slides: SlideStatus[], memory: DeckMemory): SlideStatus[] {
  return slides.flatMap((s) => {
    const quiet = new Set<string>();
    for (const id of s.speakerIds) {
      const key = `deck-photo:${eventId}:${id.toLowerCase()}`;
      const line = s.photos.find((p) => p.speakerId === id)?.line;
      if (line === undefined) {
        if (memory.get(key)) memory.set(key, '');
      } else if (memory.get(key) === s.facts) quiet.add(line);
      else memory.set(key, s.facts);
    }
    if (quiet.size === 0) return [s];
    const blocked = s.blocked.filter((b) => !quiet.has(b));
    return blocked.length > 0 ? [{ ...s, blocked }] : [];
  });
}
