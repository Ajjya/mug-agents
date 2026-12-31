import { crc32, deflateRawSync } from 'node:zlib';
import { DocxError } from './docx.js';

/**
 * Rewrites a ZIP package (.xlsx) with some entries replaced, added or left out, and EVERY OTHER ENTRY AS IT WAS: its
 * compressed bytes are copied, never inflated and packed again. No dependency. Entries keep their order; new ones go
 * last, with the time stamp of the first entry, so the same input gives the same bytes.
 */
export function rewriteZip(
  zip: Buffer,
  changes: ReadonlyMap<string, Buffer | null /* left out */>,
): Buffer {
  const EOCD = 0x06054b50;
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0 || zip.readUInt32LE(eocd) !== EOCD) throw new DocxError('not a ZIP archive');
  const bodies: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  let stamp = 0;

  const put = (
    name: Buffer,
    e: { flags: number; method: number; stamp: number; crc: number; size: number; data: Buffer },
  ): void => {
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    // Bit 3 says the sizes follow the data; here they are always in the header.
    local.writeUInt16LE(e.flags & ~0x0008, 6);
    local.writeUInt16LE(e.method, 8);
    local.writeUInt32LE(e.stamp, 10);
    local.writeUInt32LE(e.crc, 14);
    local.writeUInt32LE(e.data.length, 18);
    local.writeUInt32LE(e.size, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    bodies.push(local, name, e.data);
    centrals.push(central, name);
    offset += local.length + name.length + e.data.length;
  };
  const packed = (content: Buffer) => ({
    flags: 0x0800, // the name is UTF-8
    method: 8,
    stamp,
    crc: crc32(content),
    size: content.length,
    data: deflateRawSync(content),
  });

  const left = new Map(changes);
  let count = 0;
  let p = zip.readUInt32LE(eocd + 16);
  for (let n = zip.readUInt16LE(eocd + 10); n > 0; n--) {
    if (zip.readUInt32LE(p) !== 0x02014b50) throw new DocxError('corrupt ZIP central directory');
    const nameLen = zip.readUInt16LE(p + 28);
    const name = zip.subarray(p + 46, p + 46 + nameLen);
    const local = zip.readUInt32LE(p + 42);
    if (count === 0 && stamp === 0) stamp = zip.readUInt32LE(p + 12);
    const change = left.get(name.toString('utf8'));
    left.delete(name.toString('utf8'));
    if (change === undefined) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      put(name, {
        flags: zip.readUInt16LE(p + 8),
        method: zip.readUInt16LE(p + 10),
        stamp: zip.readUInt32LE(p + 12),
        crc: zip.readUInt32LE(p + 16),
        size: zip.readUInt32LE(p + 24),
        data: zip.subarray(start, start + zip.readUInt32LE(p + 20)),
      });
      count++;
    } else if (change !== null) {
      put(name, packed(change));
      count++;
    }
    p += 46 + nameLen + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
  }
  for (const [name, content] of left) {
    if (content === null) continue;
    put(Buffer.from(name, 'utf8'), packed(content));
    count++;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...bodies, directory, end]);
}
