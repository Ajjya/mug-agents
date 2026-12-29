import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MaterialError,
  sniffImage,
  storePhoto,
  storeSpeakerDeck,
  storeSpeakerPhoto,
} from '../../src/events/material.js';

/** A system image macOS always ships, converted to HEIC by the test itself (no binary fixture in the repository). */
const SAMPLE_HEIC_SOURCE = '/System/Library/Desktop Pictures/Mac Blue.heic';

/** A throwaway git repository whose `private/` is ignored, like the real one. */
function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'm5-material-'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(dir, '.gitignore'), 'private/\n');
  return dir;
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
/** The first bytes of a phone's HEIC: size, 'ftyp', brand 'heic'. */
const HEIC = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from('ftypheic', 'latin1'),
  Buffer.alloc(16),
]);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('speaker photos: files the organiser supplies, never fetched', () => {
  it('stores an image under private/events/<id>/photos', () => {
    const root = repo();
    const src = join(root, 'p.jpg');
    writeFileSync(src, JPEG);
    const r = storeSpeakerPhoto('eeeeeeeeeeeeeeeeeeeeeee1', 'aaaaaaaaaaaaaaaaaaaaaaa1', src, {
      root,
      now: new Date('2027-01-01T00:00:00Z'),
    });
    expect(r.kind).toBe('jpeg');
    expect(r.path).toMatch(
      /^private\/events\/eeeeeeeeeeeeeeeeeeeeeee1\/photos\/aaaaaaaaaaaaaaaaaaaaaaa1-.*\.jpg$/,
    );
    expect(readFileSync(join(root, r.path)).equals(JPEG)).toBe(true);
  });

  it('accepts HEIC, which is what a phone writes', () => {
    expect(sniffImage(HEIC)).toBe('heic');
  });

  it('READS a HEIC: stores a JPEG for the listing, posts and deck, and keeps the original beside it', () => {
    const root = repo();
    const src = join(root, 'IMG_0001.HEIC');
    writeFileSync(src, HEIC);
    const r = storePhoto('eeeeeeeeeeeeeeeeeeeeeee1', 'event', src, {
      root,
      convertHeic: (_from, to) => {
        writeFileSync(to, JPEG);
      },
    });
    expect(r.kind).toBe('jpeg');
    expect(r.path).toMatch(/^private\/events\/eeeeeeeeeeeeeeeeeeeeeee1\/photos\/event-.*\.jpg$/);
    expect(r.original).toBe(r.path.replace(/\.jpg$/, '.heic'));
    expect(readFileSync(join(root, r.original ?? '')).equals(HEIC)).toBe(true);
  });

  it('a HEIC that cannot be converted stores nothing, rather than an unusable file', () => {
    const root = repo();
    const src = join(root, 'IMG_0002.HEIC');
    writeFileSync(src, HEIC);
    const fail = (): void => {
      throw new MaterialError('no converter');
    };
    expect(() =>
      storePhoto('eeeeeeeeeeeeeeeeeeeeeee1', 'event', src, { root, convertHeic: fail }),
    ).toThrow(MaterialError);
    const notJpeg = (_f: string, to: string): void => {
      writeFileSync(to, 'not a jpeg');
    };
    expect(() =>
      storePhoto('eeeeeeeeeeeeeeeeeeeeeee1', 'event', src, { root, convertHeic: notJpeg }),
    ).toThrow(/did not give a JPEG/);
    expect(existsSync(join(root, 'private', 'events', 'eeeeeeeeeeeeeeeeeeeeeee1', 'photos'))).toBe(
      true,
    );
    expect(
      readdirSync(join(root, 'private', 'events', 'eeeeeeeeeeeeeeeeeeeeeee1', 'photos')),
    ).toEqual([]);
  });

  it.runIf(process.platform === 'darwin')(
    'converts a real HEIC with macOS sips',
    () => {
      const root = repo();
      const heic = join(root, 'real.heic');
      const made = spawnSync('sips', ['-s', 'format', 'heic', SAMPLE_HEIC_SOURCE, '--out', heic]);
      expect(made.status).toBe(0);
      const r = storePhoto('eeeeeeeeeeeeeeeeeeeeeee1', 'aaaaaaaaaaaaaaaaaaaaaaa1', heic, { root });
      expect(sniffImage(readFileSync(join(root, r.path)))).toBe('jpeg');
      expect(sniffImage(readFileSync(join(root, r.original ?? '')))).toBe('heic');
    },
    30_000,
  );

  it('refuses a file that is not an image, whatever it is called', () => {
    const root = repo();
    const src = join(root, 'not-a-photo.jpg');
    writeFileSync(src, '%PDF-1.7 not an image');
    expect(() =>
      storeSpeakerPhoto('eeeeeeeeeeeeeeeeeeeeeee1', 'aaaaaaaaaaaaaaaaaaaaaaa1', src, { root }),
    ).toThrow(MaterialError);
  });

  it('refuses a URL: nothing is downloaded', () => {
    expect(() =>
      storeSpeakerPhoto(
        'eeeeeeeeeeeeeeeeeeeeeee1',
        'aaaaaaaaaaaaaaaaaaaaaaa1',
        'https://media.licdn.com/p.jpg',
      ),
    ).toThrow(/Nothing is fetched/);
  });

  it('performs no network fetch while storing a photo', () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('network!');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const root = repo();
    const src = join(root, 'p.jpg');
    writeFileSync(src, JPEG);
    storeSpeakerPhoto('eeeeeeeeeeeeeeeeeeeeeee1', 'aaaaaaaaaaaaaaaaaaaaaaa1', src, { root });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('the photo path imports no network module and names no fetch (source scan)', () => {
    const code = readFileSync('src/events/material.ts', 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(
      /\bfetch\s*\(|node:https?|from\s+['"]https?['"]|node:net|undici|axios|XMLHttpRequest/,
    );
  });

  it('refuses to write where git would track it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'm5-unignored-'));
    spawnSync('git', ['init', '-q'], { cwd: dir });
    const src = join(dir, 'p.jpg');
    writeFileSync(src, JPEG);
    expect(() =>
      storeSpeakerPhoto('eeeeeeeeeeeeeeeeeeeeeee1', 'aaaaaaaaaaaaaaaaaaaaaaa1', src, { root: dir }),
    ).toThrow();
  });
});

describe('speaker decks', () => {
  it('stores any non-empty file, keeping its extension', () => {
    const root = repo();
    const src = join(root, 'talk.PDF');
    writeFileSync(src, '%PDF-1.7');
    const r = storeSpeakerDeck('eeeeeeeeeeeeeeeeeeeeeee1', 'aaaaaaaaaaaaaaaaaaaaaaa1', src, {
      root,
    });
    expect(r.path).toMatch(/\/decks\/aaaaaaaaaaaaaaaaaaaaaaa1-.*\.pdf$/);
  });
});
