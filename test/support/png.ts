import { crc32, deflateSync } from 'node:zlib';

type Rgba = readonly [number, number, number, number];

/** A real 8-bit RGBA PNG, each pixel as `at` says. */
export function realPng(width: number, height: number, at: (x: number, y: number) => Rgba): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) raw.set(at(x, y), y * (width * 4 + 1) + 1 + x * 4);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** `colour` on the left half, nothing on the right. */
export const halfInk = (width: number, height: number, [r, g, b]: readonly number[]): Buffer =>
  realPng(width, height, (x) => (x < width / 2 ? [r ?? 0, g ?? 0, b ?? 0, 255] : [0, 0, 0, 0]));
