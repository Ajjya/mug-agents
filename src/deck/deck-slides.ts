import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { RecordContext } from '../events/record-view.js';
import { isOver } from '../events/readiness.js';
import { findFolder, folderPrefix, TwoFoldersError } from './deck.service.js';

/**
 * The slide images of an event as the last build left them in its folder, for a chat to put in a post. Reads only, and
 * makes nothing, not even the folder: what is not there is said.
 */

export interface SlideImage {
  /** "03-talk-1-ana-ferreira.png". */
  name: string;
  /** Absolute. */
  path: string;
  /** False: something on the slide is missing (NOT-READY in its name). It is not one to publish. */
  ready: boolean;
}

export interface EventSlides {
  images: SlideImage[];
  /** Why there is none, or why they cannot be read. Null when there are. */
  problem: string | null;
}

export function eventSlides(
  ctx: RecordContext,
  /** DECK_OUTPUT_DIR: relative to the repository unless absolute. */
  outputDir: string,
  root: string,
  now: Date,
): EventSlides {
  const none = (problem: string): EventSlides => ({ images: [], problem });
  const e = ctx.event;
  if (!e.date) return none('The event has no date, so it has no deck.');
  const assets = outputDir.startsWith('/') ? outputDir : join(root, outputDir);
  try {
    if (!existsSync(assets))
      return none(
        'The assets folder is not there, or this program may not see it (DECK_OUTPUT_DIR).',
      );
    const folder = findFolder(assets, folderPrefix(e.date, ctx.timeZone));
    const dir = folder === undefined ? undefined : join(folder, 'slides');
    if (dir === undefined || !existsSync(dir))
      return none(
        isOver(ctx, now)
          ? 'No slides: the event is over, and the daily run makes them only before it.'
          : 'No slides yet: the daily run makes them.',
      );
    const real = realpathSync(dir);
    if (!real.startsWith(realpathSync(assets) + sep))
      return none('The slides folder leads outside the assets folder: not read.');
    const images = readdirSync(real)
      .filter((n) => /^\d\d-.+\.png$/.test(n) && lstatSync(join(real, n)).isFile())
      .sort()
      .map((name) => ({ name, path: join(real, name), ready: !name.includes('-NOT-READY') }));
    return images.length > 0 ? { images, problem: null } : none('The slides folder has no images.');
  } catch (err) {
    if (err instanceof TwoFoldersError) return none(err.message);
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES')
      return none(
        'The assets folder cannot be read: macOS has not given this program access to it.',
      );
    throw err;
  }
}
