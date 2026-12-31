import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { assertGitIgnored } from '../privacy/git-ignored.js';
import { SIGNATURE_PATH } from './expense-workbook.js';
import { sniffImage } from './material.js';

/**
 * The organiser's signature, for the expense form, which takes a PNG. Any image will do: `private/signature.png`, or a
 * photo beside it (`signature.jpg`, `signature.heic`), which is converted when a report is made. The original is kept
 * beside the PNG, as a speaker's photo is.
 *
 * The conversion is macOS's own ImageIO, on this machine. Not `sips`: it leaves a photo that the phone stored sideways
 * lying on its side.
 */

const NAME = /^signature\.[a-z0-9]+$/i;
/** Far more than the form shows, and a phone's photo is not carried whole into it. */
const LONG_SIDE = 1200;

const readHead = (path: string): Buffer => readFileSync(path).subarray(0, 32);

/** An image by its bytes: what the photos take, and the others macOS reads. */
function isImage(head: Buffer): boolean {
  const start = head.subarray(0, 4).toString('latin1');
  return (
    sniffImage(head) !== undefined ||
    start === 'II*\0' ||
    start === 'MM\0*' ||
    start.startsWith('BM') ||
    head.subarray(4, 12).toString('latin1') === 'ftypavif'
  );
}

/**
 * The file to sign with. One beside signature.png was put there after it (a converted one is renamed), so it wins; of
 * two, the newest. `notImage`: only files that are no image are there.
 */
function find(root: string): { path: string } | { notImage: string } | undefined {
  const png = join(root, SIGNATURE_PATH);
  const dir = dirname(png);
  if (!existsSync(dir)) return undefined;
  const files = readdirSync(dir)
    .filter((n) => NAME.test(n))
    // On a Mac's disk signature.PNG is signature.png.
    .map((n) => (n.toLowerCase() === 'signature.png' && existsSync(png) ? png : join(dir, n)))
    .filter((p) => statSync(p).isFile())
    .sort(
      (a, b) => Number(a === png) - Number(b === png) || statSync(b).mtimeMs - statSync(a).mtimeMs,
    );
  const path = files.find((p) => isImage(readHead(p)));
  if (path) return { path };
  return files[0] ? { notImage: `private/${basename(files[0])} is not an image` } : undefined;
}

/** Why there is nothing to sign with: '' when no file is there. Undefined: there is. Looks only, converts nothing. */
export function signatureProblem(root: string): string | undefined {
  const found = find(root);
  if (!found) return '';
  return 'notImage' in found ? found.notImage : undefined;
}

const JXA = String.raw`
ObjC.import('Foundation'); ObjC.import('ImageIO'); ObjC.import('AppKit');
function run(argv) {
  const src = $.CGImageSourceCreateWithData($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile, $());
  const o = $.NSMutableDictionary.alloc.init;
  o.setObjectForKey(true, 'kCGImageSourceCreateThumbnailFromImageAlways');
  o.setObjectForKey(true, 'kCGImageSourceCreateThumbnailWithTransform');
  o.setObjectForKey(Number(argv[0]), 'kCGImageSourceThumbnailMaxPixelSize');
  const rep = $.NSBitmapImageRep.alloc.initWithCGImage($.CGImageSourceCreateThumbnailAtIndex(src, 0, o));
  return ObjC.unwrap(rep.representationUsingTypeProperties(4, $.NSDictionary.dictionary).base64EncodedStringWithOptions(0));
}`;

/** Upright, as the camera held it, and as a PNG. Undefined when macOS cannot read it. */
function toPng(image: Buffer): Buffer | undefined {
  const r = spawnSync('osascript', ['-l', 'JavaScript', '-e', JXA, String(LONG_SIDE)], {
    input: image,
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) return undefined;
  const png = Buffer.from(r.stdout.toString('latin1'), 'base64');
  return sniffImage(png.subarray(0, 32)) === 'png' ? png : undefined;
}

export interface Signature {
  png: Buffer;
  /** Set when it was converted: stores the PNG as signature.png with the original beside it, and says so. */
  store?: () => string;
}

/** The signature as the form takes it, or why there is none. Nothing is written until `store`. */
export function readSignature(
  root: string,
  now: Date = new Date(),
): Signature | { refusal: string } {
  const found = find(root);
  if (!found) return { refusal: `your signature is not at ${SIGNATURE_PATH}` };
  if ('notImage' in found) return { refusal: `your signature: ${found.notImage}` };
  const { path } = found;
  const dest = join(root, SIGNATURE_PATH);
  const bytes = readFileSync(path);
  const isPng = sniffImage(bytes.subarray(0, 32)) === 'png';
  if (isPng && path === dest) return { png: bytes };
  const png = isPng ? bytes : toPng(bytes);
  if (!png)
    return {
      refusal: `your signature: private/${basename(path)} could not be read as an image (macOS reads it)`,
    };
  return {
    png,
    store: () => {
      assertGitIgnored(dest, { cwd: root });
      const stamp = now.toISOString().replace(/[:.]/g, '-');
      const beside = (what: string, ext: string): string =>
        join(dirname(dest), `signature-${what}-${stamp}${ext}`);
      const fresh = beside('new', '.png');
      writeFileSync(fresh, png, { mode: 0o600, flag: 'wx' });
      // The PNG it takes the place of is kept too: nothing of yours is written over.
      if (path !== dest && existsSync(dest)) renameSync(dest, beside('earlier', '.png'));
      const original = beside('original', extname(path).toLowerCase());
      renameSync(path, original);
      renameSync(fresh, dest);
      return `Your signature was converted to ${SIGNATURE_PATH}; the original is private/${basename(original)}`;
    },
  };
}
