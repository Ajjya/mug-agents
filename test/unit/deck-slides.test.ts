import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eventSlides } from '../../src/deck/deck-slides.js';
import type { RecordContext } from '../../src/events/record-view.js';

/** The slide images of an event, found and never made. */

const NOW = new Date('2026-12-31T09:00:00Z');
let root: string;
const ctx = (date: string | null = '2027-02-23T18:30:00.000Z'): RecordContext =>
  ({ event: { date }, timeZone: 'Europe/Lisbon' }) as unknown as RecordContext;
const folder = (name: string, files: string[] = []): string => {
  const dir = join(root, 'out', name, 'slides');
  mkdirSync(dir, { recursive: true });
  for (const f of files) writeFileSync(join(dir, f), 'x');
  return dir;
};
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'slides-')));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('the slides of an event', () => {
  it('absolute paths in order, the unfinished ones marked, other files left out', () => {
    const dir = folder('20270223 MUG - NORVELA', [
      '02-talk-1-ana-ferreira-NOT-READY.png',
      '01-opening.png',
      '.01-opening.png.new',
      'mine.png',
    ]);
    expect(eventSlides(ctx(), 'out', root, NOW)).toEqual({
      problem: null,
      images: [
        { name: '01-opening.png', path: join(dir, '01-opening.png'), ready: true },
        {
          name: '02-talk-1-ana-ferreira-NOT-READY.png',
          path: join(dir, '02-talk-1-ana-ferreira-NOT-READY.png'),
          ready: false,
        },
      ],
    });
  });

  it('what is not there is said, and not made', () => {
    expect(eventSlides(ctx(null), 'out', root, NOW).problem).toMatch(/no date/);
    expect(eventSlides(ctx(), 'out', root, NOW).problem).toMatch(/not there/);
    folder('20270319 MUG', ['01-opening.png']);
    expect(eventSlides(ctx(), 'out', root, NOW).problem).toMatch(/No slides yet/);
    expect(eventSlides(ctx('2026-05-06T17:30:00.000Z'), 'out', root, NOW).problem).toMatch(
      /is over/,
    );
    expect(readdirSync(join(root, 'out'))).toEqual(['20270319 MUG']);
  });

  it('two folders for the day, or a link out of the assets folder: no images', () => {
    folder('20270223 MUG', ['01-opening.png']);
    const second = folder('20270223 MUG - copy');
    expect(eventSlides(ctx(), 'out', root, NOW)).toMatchObject({ images: [] });
    expect(eventSlides(ctx(), 'out', root, NOW).problem).toMatch(/two or more folders/);
    rmSync(join(second, '..'), { recursive: true });
    const outside = join(root, 'elsewhere');
    mkdirSync(outside);
    writeFileSync(join(outside, '01-opening.png'), 'x');
    rmSync(join(root, 'out', '20270223 MUG', 'slides'), { recursive: true });
    symlinkSync(outside, join(root, 'out', '20270223 MUG', 'slides'));
    expect(eventSlides(ctx(), 'out', root, NOW).problem).toMatch(/leads outside/);
  });

  it('a folder macOS will not let it read is a sentence, not a failure', () => {
    folder('20270223 MUG', ['01-opening.png']);
    chmodSync(join(root, 'out'), 0o000);
    try {
      expect(eventSlides(ctx(), 'out', root, NOW).problem).toMatch(/cannot be read/);
    } finally {
      chmodSync(join(root, 'out'), 0o700);
    }
  });
});
