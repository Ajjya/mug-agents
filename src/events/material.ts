import { spawnSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import type { LogoPurpose } from '../domain/organisation-logo.js';
import { assertGitIgnored } from '../privacy/git-ignored.js';
import { stageFile, takeFile, whyGone } from './staging.js';

/**
 * M5 §5.5–5.6: a speaker's photo and deck, as FILES the organiser supplies. Stored beside the event's other material,
 * under the private root (private/events/<eventId>/), which the write guard checks before anything is copied.
 *
 * Nothing here touches the network, and nothing ever will: no fetch, no http, no download from a LinkedIn URL. Where a
 * photo came from decides whether it may be published, and only the organiser knows, so a photo carries their own
 * words about its source. test/unit/event-material.test.ts asserts both: no network module is imported, and no fetch
 * happens while a photo is stored.
 */

export class MaterialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MaterialError';
  }
}

export type ImageKind = 'jpeg' | 'png' | 'gif' | 'webp' | 'heic';

/** What the file IS, from its first bytes. The extension is not trusted. */
export function sniffImage(head: Buffer): ImageKind | undefined {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'png';
  if (
    head.subarray(0, 6).toString('latin1') === 'GIF87a' ||
    head.subarray(0, 6).toString('latin1') === 'GIF89a'
  )
    return 'gif';
  if (
    head.subarray(0, 4).toString('latin1') === 'RIFF' &&
    head.subarray(8, 12).toString('latin1') === 'WEBP'
  )
    return 'webp';
  // ISO BMFF: size(4) 'ftyp' brand(4). HEIC/HEIF brands, which is what a phone writes.
  if (head.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = head.subarray(8, 12).toString('latin1');
    if (['heic', 'heix', 'hevc', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) return 'heic';
  }
  return undefined;
}

/**
 * HEIC -> JPEG, on this machine, with macOS's own `sips` (no network, no new dependency). A phone's HEIC is what the
 * organiser shoots; the listing, the posts and the deck need a JPEG. Throws MaterialError when it cannot be done, so a
 * HEIC is READ, never stored as an unusable file and merely reported.
 */
export type HeicConverter = (src: string, dest: string) => void;
export const sipsConverter: HeicConverter = (src, dest) => {
  const r = spawnSync('sips', ['-s', 'format', 'jpeg', src, '--out', dest], { encoding: 'utf8' });
  if (r.error || r.status !== 0)
    throw new MaterialError(
      `Could not convert the HEIC ${src} to JPEG (${r.error ? "sips, macOS's image tool, is not available here" : `sips exited ${String(r.status)}`}). Nothing was stored.`,
    );
};

function readHead(path: string, n = 32): Buffer {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(n);
    const got = readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, got);
  } finally {
    closeSync(fd);
  }
}

function mustBeLocalFile(file: string, root = process.cwd()): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(file))
    throw new MaterialError(
      `"${file}" is a URL. Nothing is fetched: download it yourself and give the file.`,
    );
  const abs = resolve(file);
  let st;
  try {
    st = statSync(abs);
  } catch {
    throw new MaterialError(whyGone(abs, root) ?? `No file at ${file}`);
  }
  if (!st.isFile()) throw new MaterialError(`${file} is not a file`);
  if (st.size === 0) throw new MaterialError(`${file} is empty`);
  return abs;
}

export interface StoredFile {
  /** Repository-relative. */
  path: string;
}

/** A file on its way to the record: a staged one was moved, and goes back when the record is then not written. */
export interface TakenFile extends StoredFile {
  putBack: () => void;
}

export interface StoreOptions {
  /** The repository root (default: cwd). */
  root?: string;
  now?: Date;
}

/** The destination for one stored file, after the write guard. */
function destination(
  kind: 'photos' | 'decks' | 'receipts' | 'outputs',
  eventId: string,
  owner: string,
  ext: string,
  opts: StoreOptions,
): { root: string; dest: string } {
  const root = opts.root ?? process.cwd();
  const dir = join(root, 'private', 'events', eventId, kind);
  // The guard before the first byte is written: the destination must be ignored by git and under the private root.
  assertGitIgnored(dir, { cwd: root, directory: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = (opts.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
  return { root, dest: join(dir, `${owner}-${stamp}${ext}`) };
}

const rel = (root: string, p: string): string => relative(root, p).split('\\').join('/');

/**
 * Where `event receipts` keeps its DRAFT (not the record): private/events/<eventId>/receipts/draft.json, after the
 * same write guard. `expense accept` reads it back.
 */
export function receiptDraftPath(
  eventId: string,
  opts: { root?: string } = {},
): { abs: string; rel: string } {
  return receiptsDirFile(eventId, 'draft.json', opts);
}

/** The pinned descriptions, by receipt file hash: re-reading a receipt gives the description it was first given. */
export function receiptPinsPath(
  eventId: string,
  opts: { root?: string } = {},
): { abs: string; rel: string } {
  return receiptsDirFile(eventId, 'descriptions.json', opts);
}

/** The event's receipts folder, guarded and created. */
export function receiptsDir(eventId: string, opts: { root?: string } = {}): string {
  const root = opts.root ?? process.cwd();
  const dir = join(root, 'private', 'events', eventId, 'receipts');
  assertGitIgnored(dir, { cwd: root, directory: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function receiptsDirFile(
  eventId: string,
  name: string,
  opts: { root?: string },
): { abs: string; rel: string } {
  const root = opts.root ?? process.cwd();
  const abs = join(receiptsDir(eventId, opts), name);
  return { abs, rel: rel(root, abs) };
}

export function storeFile(
  kind: 'photos' | 'decks' | 'receipts',
  eventId: string,
  owner: string,
  abs: string,
  ext: string,
  opts: StoreOptions,
): TakenFile {
  const { root, dest } = destination(kind, eventId, owner, ext, opts);
  const putBack = takeFile(abs, dest, root);
  return { path: rel(root, dest), putBack };
}

/** A speaker's photo sent to the bot, staged for Write. Undefined when the bytes are not a picture a slide can use. */
export function saveIncomingPhoto(
  proposalId: string,
  bytes: Buffer,
  opts: { root?: string } = {},
): string | undefined {
  const kind = sniffImage(bytes.subarray(0, 32));
  if (kind !== 'jpeg' && kind !== 'png' && kind !== 'heic') return undefined;
  return stageFile('photo', bytes, kind === 'jpeg' ? 'jpg' : kind, {
    root: opts.root ?? process.cwd(),
    proposalId,
  });
}

/** Width and height in pixels, from the header of a PNG or a JPEG. */
export function imageSize(b: Buffer): { width: number; height: number } | undefined {
  const kind = sniffImage(b.subarray(0, 32));
  const size = (width: number, height: number) =>
    width > 0 && height > 0 ? { width, height } : undefined;
  if (kind === 'png' && b.length >= 24) return size(b.readUInt32BE(16), b.readUInt32BE(20));
  if (kind !== 'jpeg') return undefined;
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return undefined;
    const marker = b[i + 1] ?? 0;
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    // A frame header (SOF0-15), which C4, C8 and CC are not.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return size(b.readUInt16BE(i + 7), b.readUInt16BE(i + 5));
    i += 2 + b.readUInt16BE(i + 2);
  }
  return undefined;
}

export interface StoredPhoto extends TakenFile {
  /** What `path` is: never HEIC, which is converted. */
  kind: Exclude<ImageKind, 'heic'>;
  /** The file as shot, kept beside the conversion, when the photo was HEIC. */
  original?: string;
}

export interface PhotoOptions extends StoreOptions {
  /** HEIC -> JPEG (default: macOS sips). */
  convertHeic?: HeicConverter;
}

/**
 * §5.5. A photo of a speaker (`owner` = their id) or of the event itself (`owner` = 'event'). Refuses anything that is
 * not an image by its bytes. A HEIC, which is what a phone writes, is READ: converted to JPEG, and kept as shot beside
 * the conversion.
 */
export function storePhoto(
  eventId: string,
  owner: string,
  file: string,
  opts: PhotoOptions = {},
): StoredPhoto {
  const abs = mustBeLocalFile(file, opts.root);
  const kind = sniffImage(readHead(abs));
  if (!kind)
    throw new MaterialError(
      `${file} is not an image (JPEG, PNG, GIF, WebP or HEIC, by its contents). Nothing was stored.`,
    );
  if (kind !== 'heic') {
    const ext = kind === 'jpeg' ? '.jpg' : `.${kind}`;
    return { ...storeFile('photos', eventId, owner, abs, ext, opts), kind };
  }
  const { root, dest } = destination('photos', eventId, owner, '.jpg', opts);
  (opts.convertHeic ?? sipsConverter)(abs, dest);
  if (sniffImage(readHead(dest)) !== 'jpeg') {
    rmSync(dest, { force: true });
    throw new MaterialError(`Converting ${file} did not give a JPEG. Nothing was stored.`);
  }
  const original = dest.replace(/\.jpg$/, '.heic');
  const putBack = takeFile(abs, original, root);
  return { path: rel(root, dest), kind: 'jpeg', original: rel(root, original), putBack };
}

/** §5.5, a speaker's photo. */
export function storeSpeakerPhoto(
  eventId: string,
  speakerId: string,
  file: string,
  opts: PhotoOptions = {},
): StoredPhoto {
  return storePhoto(eventId, speakerId, file, opts);
}

/**
 * M12. An organisation's logo for one purpose: private/organisations/<id>/. PNG or JPEG, named for the purpose
 * (`logo-for-main-slide-...`). `original`: the vector file it was drawn from, kept beside it.
 */
export function storeOrganisationLogo(
  organisationId: string,
  purpose: LogoPurpose,
  file: string,
  opts: StoreOptions & { original?: string } = {},
): TakenFile & { original?: string } {
  const abs = mustBeLocalFile(file, opts.root);
  const kind = sniffImage(readHead(abs));
  if (kind !== 'png' && kind !== 'jpeg')
    throw new MaterialError(
      `${file} is not a PNG or a JPEG, by its contents (an SVG or a PDF is drawn to a PNG first). Nothing was stored.`,
    );
  const root = opts.root ?? process.cwd();
  const dir = join(root, 'private', 'organisations', organisationId);
  assertGitIgnored(dir, { cwd: root, directory: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = (opts.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
  const base = join(
    dir,
    `logo-for-${purpose.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}-${stamp}`,
  );
  const dest = `${base}.${kind === 'png' ? 'png' : 'jpg'}`;
  const from = opts.original === undefined ? undefined : mustBeLocalFile(opts.original, root);
  const imageBack = takeFile(abs, dest, root);
  if (!from) return { path: rel(root, dest), putBack: imageBack };
  const original = `${base}-original${extname(from).toLowerCase()}`;
  let originalBack: () => void;
  try {
    originalBack = takeFile(from, original, root);
  } catch (err) {
    imageBack();
    throw err;
  }
  return {
    path: rel(root, dest),
    original: rel(root, original),
    putBack: () => {
      imageBack();
      originalBack();
    },
  };
}

/**
 * The text and the image of an output that waits to be published: private/events/<eventId>/outputs/. The image is
 * copied, because the deck's folder is rebuilt every day and may be on another disk.
 */
export function storeOutput(
  eventId: string,
  name: string,
  a: { text: string; image?: string },
  opts: StoreOptions = {},
): { text: string; image?: string } {
  const from = a.image === undefined ? undefined : mustBeLocalFile(a.image);
  const kind = from === undefined ? undefined : sniffImage(readHead(from));
  if (from !== undefined && (!kind || kind === 'heic'))
    throw new MaterialError(
      `${a.image ?? ''} is not a JPEG, PNG, GIF or WebP, by its contents. Nothing was stored.`,
    );
  const { root, dest } = destination('outputs', eventId, name, '.md', opts);
  writeFileSync(dest, `${a.text}\n`, { mode: 0o600, flag: 'wx' });
  if (from === undefined || !kind) return { text: rel(root, dest) };
  const image = dest.replace(/\.md$/, kind === 'jpeg' ? '.jpg' : `.${kind}`);
  copyFileSync(from, image);
  return { text: rel(root, dest), image: rel(root, image) };
}

/** The expense report's two files, beside the outputs that wait to be published. */
export function storeReport(
  eventId: string,
  a: { form: Buffer; receipts?: Buffer },
  opts: StoreOptions = {},
): { form: string; receipts?: string } {
  const put = (name: string, ext: string, bytes: Buffer): string => {
    const { root, dest } = destination('outputs', eventId, name, ext, opts);
    writeFileSync(dest, bytes, { mode: 0o600, flag: 'wx' });
    return rel(root, dest);
  };
  const form = put('expense-report', '.xlsx', a.form);
  return a.receipts ? { form, receipts: put('expense-receipts', '.pdf', a.receipts) } : { form };
}

/** §5.6. Any non-empty file: PDF, PowerPoint, Keynote. Extracting an image from it is a later milestone's job. */
export function storeSpeakerDeck(
  eventId: string,
  speakerId: string,
  file: string,
  opts: StoreOptions = {},
): StoredFile {
  const abs = mustBeLocalFile(file);
  return storeFile('decks', eventId, speakerId, abs, extname(abs).toLowerCase(), opts);
}
