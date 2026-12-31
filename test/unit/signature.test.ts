import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { imageSize, sniffImage } from '../../src/events/material.js';
import { readSignature, signatureProblem } from '../../src/events/signature.js';
import { ignoredTmpDir } from '../support/ignored-tmp.js';
import { halfInk } from '../support/png.js';

/** The form needs a PNG; the organiser may put any image of their signature in private/. */

let root: string;
const NOW = new Date('2027-03-01T10:00:00.000Z');
const at = (name: string): string => join(root, 'private', name);
const there = (): string[] => readdirSync(join(root, 'private')).sort();
const read = () => {
  const r = readSignature(root, NOW);
  if ('refusal' in r) throw new Error(r.refusal);
  return r;
};

const PNG = halfInk(200, 100, [0, 0, 0]);

beforeEach(() => {
  root = dirname(ignoredTmpDir('signature-'));
});

/** A real JPEG or HEIC of 200 by 100, made by macOS. */
function photo(name: string, format: 'jpeg' | 'heic'): Buffer {
  const from = join(root, 'from.png');
  writeFileSync(from, PNG);
  expect(
    spawnSync('sips', ['-s', 'format', format, from, '--out', at(name)], { stdio: 'ignore' })
      .status,
  ).toBe(0);
  return readFileSync(at(name));
}
/** The same JPEG as a phone held upright stores it: lying on its side, with a tag that says to turn it. */
function sideways(jpeg: Buffer): Buffer {
  const exif = Buffer.from(
    '457869660000' + '4d4d002a00000008' + '0001' + '011200030000000100060000' + '00000000',
    'hex',
  );
  const size = Buffer.alloc(2);
  size.writeUInt16BE(exif.length + 2);
  return Buffer.concat([
    jpeg.subarray(0, 2),
    Buffer.from([0xff, 0xe1]),
    size,
    exif,
    jpeg.subarray(2),
  ]);
}

describe('the signature: any image will do', () => {
  it('a PNG in its place is used byte for byte, and nothing is to be stored', () => {
    writeFileSync(at('signature.png'), PNG);
    expect(read()).toEqual({ png: PNG });
  });

  it('nothing there, or a file that is no image: no signature, and why', () => {
    expect(signatureProblem(root)).toBe('');
    expect(readSignature(root)).toEqual({
      refusal: 'your signature is not at private/signature.png',
    });
    writeFileSync(at('signature.pdf'), '%PDF-1.7');
    expect(signatureProblem(root)).toBe('private/signature.pdf is not an image');
    expect(readSignature(root)).toEqual({
      refusal: 'your signature: private/signature.pdf is not an image',
    });
  });

  it('another file beginning with the name is not it', () => {
    writeFileSync(at('signature-original-2027.jpg'), PNG);
    expect(signatureProblem(root)).toBe('');
  });

  it('a PNG under another name replaces the one before it, which is kept', () => {
    const later = halfInk(20, 10, [255, 0, 0]);
    writeFileSync(at('signature.png'), PNG);
    writeFileSync(at('signature.jpg'), later);
    const s = read();
    expect(s.png).toEqual(later);
    s.store?.();
    expect(readFileSync(at('signature.png'))).toEqual(later);
    expect(readFileSync(at('signature-earlier-2027-03-01T10-00-00-000Z.png'))).toEqual(PNG);
  });
});

describe.skipIf(process.platform !== 'darwin')('a photo is converted, with macOS ImageIO', () => {
  it.each(['jpeg', 'heic'] as const)('%s: a PNG, with the original kept beside it', (format) => {
    const name = format === 'jpeg' ? 'signature.jpg' : 'signature.heic';
    const original = photo(name, format);
    expect(signatureProblem(root)).toBeUndefined();
    const s = read();
    expect(imageSize(s.png)).toMatchObject({ width: 200 });
    // Reading it, as a check does, writes nothing.
    expect(there()).toEqual([name]);

    expect(s.store?.()).toContain('the original is private/signature-original-2027-03-01');
    expect(there()).toEqual([
      `signature-original-2027-03-01T10-00-00-000Z.${format === 'jpeg' ? 'jpg' : 'heic'}`,
      'signature.png',
    ]);
    expect(readFileSync(at(there()[0] ?? ''))).toEqual(original);
    expect(read()).toEqual({ png: s.png });
  });

  it('a photo stored on its side comes out upright', () => {
    writeFileSync(at('signature.jpg'), sideways(photo('signature.jpg', 'jpeg')));
    expect(imageSize(read().png)).toEqual({ width: 100, height: 200 });
  });

  it('a JPEG called signature.png is converted too', () => {
    const jpeg = photo('signature.jpg', 'jpeg');
    spawnSync('mv', [at('signature.jpg'), at('signature.png')]);
    const s = read();
    expect(sniffImage(s.png)).toBe('png');
    s.store?.();
    expect(readFileSync(at('signature-original-2027-03-01T10-00-00-000Z.png'))).toEqual(jpeg);
  });

  it('a damaged photo is refused when a report is made, and stays where it is', () => {
    writeFileSync(at('signature.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
    expect(readSignature(root)).toEqual({
      refusal: expect.stringContaining('private/signature.jpg could not be read') as string,
    });
    expect(there()).toEqual(['signature.jpg']);
  });
});
