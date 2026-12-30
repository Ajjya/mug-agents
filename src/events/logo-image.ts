import { spawn } from 'node:child_process';
import { inflateSync } from 'node:zlib';
import { imageSize, sniffImage } from './material.js';

/**
 * M12: a logo as it arrives (SVG, PDF, PNG or JPEG) made ready for a slide. A vector one is drawn to a transparent PNG;
 * a PNG or a JPEG is kept byte for byte. All are measured, to propose which background they are for.
 *
 * The renderer is macOS's own, driven by `osascript` as receipts are (receipt-text.ts): PDFKit, the receipts' own
 * reader, for a PDF, and AppKit for an SVG. No new dependency.
 *
 * The file is somebody else's, so it is drawn defensively, in three layers:
 *  1. `svgRefusal` refuses, before anything is drawn, entity declarations, scripts, and any reference out of the file.
 *     The DOCTYPE is taken out of what is drawn.
 *  2. AppKit's SVG drawing has no script engine, resolves no external entity and loads no reference.
 *  3. The process runs under SANDBOX: no network, no file written, none of the user's files read, no other program
 *     started. The file goes in on stdin and the PNG comes out on stdout, with an empty environment and a time limit.
 * With no sandbox there is no drawing: nothing here falls back to an unconfined run.
 */

/** Why a logo was not taken, in words for the organiser. */
export class LogoImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LogoImageError';
  }
}

/** The long side of what a vector logo is drawn to, in pixels: 520 per inch across the slide's place. */
export const VECTOR_LONG_SIDE = 2400;
const MAX_VECTOR_BYTES = 5 * 1024 * 1024;
const TIME_LIMIT_MS = 20_000;

export const SANDBOX = `(version 1)
(allow default)
(deny network*)
(deny file-write*)
(deny process-fork)
(deny process-exec*)
(allow process-exec (literal "/usr/bin/osascript"))
(deny appleevent-send)
(deny mach-lookup (global-name-prefix "com.apple.nsurlsessiond"))
(deny file-read* (subpath "/Users") (subpath "/Volumes") (subpath "/private/tmp") (subpath "/private/var/folders"))`;

/** Run by osascript. argv: what the file is, the long side in pixels (0: the picture's own). JSON on stdout. */
const JXA = String.raw`
ObjC.import('Foundation'); ObjC.import('AppKit'); ObjC.import('PDFKit');
function run(argv) {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  let w, h, draw;
  if (argv[0] === 'pdf') {
    const doc = $.PDFDocument.alloc.initWithData(data);
    if (!doc || doc.isNil()) return JSON.stringify({ error: 'unreadable' });
    const pages = Number(doc.pageCount);
    if (pages !== 1) return JSON.stringify({ error: 'pages', pages });
    const page = doc.pageAtIndex(0); const box = page.boundsForBox(1); // the crop box
    w = box.size.width; h = box.size.height;
    draw = (ctx, W, H) => { $.CGContextScaleCTM(ctx, W / w, H / h); page.drawWithBoxToContext(1, ctx); };
  } else {
    const img = $.NSImage.alloc.initWithData(data);
    if (!img || img.isNil()) return JSON.stringify({ error: 'unreadable' });
    w = img.size.width; h = img.size.height;
    draw = (ctx, W, H) => img.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, W, H), $.NSZeroRect, 2, 1);
  }
  if (!(w > 0 && h > 0 && isFinite(w) && isFinite(h))) return JSON.stringify({ error: 'no size' });
  const s = Number(argv[1]) / Math.max(w, h);
  const W = Math.max(1, Math.round(w * s)), H = Math.max(1, Math.round(h * s));
  const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, W, H, 8, 4, true, false, $.NSCalibratedRGBColorSpace, W * 4, 32)
    .bitmapImageRepByRetaggingWithColorSpace($.NSColorSpace.sRGBColorSpace);
  const g = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep);
  $.NSGraphicsContext.saveGraphicsState; $.NSGraphicsContext.setCurrentContext(g);
  draw(g.CGContext, W, H); g.flushGraphics;
  const png = rep.representationUsingTypeProperties(4, $.NSDictionary.dictionary);
  return JSON.stringify({ png: ObjC.unwrap(png.base64EncodedStringWithOptions(0)) });
}`;

export type LogoSource = 'svg' | 'pdf' | 'png' | 'jpeg';

/** Draws the file and returns the script's JSON. */
export type LogoRunner = (
  kind: 'svg' | 'pdf' | 'image',
  bytes: Buffer,
  longSide: number,
) => Promise<string>;

/** osascript, inside the sandbox. Rejects when it cannot start, fails or takes too long. */
export const sandboxed: LogoRunner = (kind, bytes, longSide) =>
  confined(['/usr/bin/osascript', '-l', 'JavaScript', '-e', JXA, kind, String(longSide)], bytes);

/** One command under SANDBOX. Exported for the test that the sandbox holds. */
export function confined(command: readonly string[], input: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn('/usr/bin/sandbox-exec', ['-p', SANDBOX, ...command], {
      env: {},
      timeout: TIME_LIMIT_MS,
      killSignal: 'SIGKILL',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const out: Buffer[] = [];
    p.stdout.on('data', (b: Buffer) => out.push(b));
    // It can end before it has read everything; its exit code says how it went.
    p.stdin.on('error', () => undefined);
    p.on('error', reject);
    p.on('close', (code, signal) => {
      if (code === 0) resolve(Buffer.concat(out).toString('utf8'));
      else reject(new Error(`the renderer stopped (${signal ?? String(code)})`));
    });
    p.stdin.end(input);
  });
}

// ---- what an SVG may hold ----------------------------------------------------------------------------------

const decode = (bytes: Buffer): string | undefined => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
};
const withoutComments = (s: string): string => s.replace(/<!--[\s\S]*?-->/g, '');
const DOCTYPE = /<!DOCTYPE[^>[]*(\[[\s\S]*?\]\s*)?>/i;

export function sniffLogo(bytes: Buffer): LogoSource | undefined {
  const image = sniffImage(bytes.subarray(0, 32));
  if (image === 'png' || image === 'jpeg') return image;
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  const text = decode(bytes);
  if (text === undefined) return undefined;
  const start = withoutComments(text)
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(DOCTYPE, '')
    .trimStart();
  return /^<(?:svg:)?svg[\s/>]/.test(start) ? 'svg' : undefined;
}

const TAG = /<([A-Za-z][\w:.-]*)((?:\s+[^\s=>/]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*\/?>/g;
const ATTRIBUTE = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const DRAWN_DATA = /^data:image\/(?:png|jpe?g);base64,/i;
/** `.a`, `#a`, `path`, and one inside another: what AppKit matches. It ignores the rest, and the colour is lost. */
const SELECTOR = /^(?:[.#]?[\w-]+|\*)(?:\s+(?:[.#]?[\w-]+|\*))*$/;

const cssRefusal = (css: string): string | undefined => {
  for (const m of css.matchAll(/url\(\s*['"]?\s*([^'")]*)/gi))
    if (!/^#/.test(m[1] ?? '')) return 'its styles refer to something outside the file';
  return undefined;
};

/**
 * Why an SVG is not drawn, or undefined. Two kinds: what could reach out of the file or run, and what the renderer would
 * silently draw wrong. A brand mark in the wrong colour is worse than none.
 */
export function svgRefusal(svg: string): string | undefined {
  const text = withoutComments(svg);
  if (/<!ENTITY/i.test(text) || DOCTYPE.exec(text)?.[1] !== undefined)
    return 'it declares XML entities, which can pull in other files';
  if (/<\?xml-stylesheet/i.test(text)) return 'it uses a stylesheet outside the file';
  for (const [, tag = '', attributes = ''] of text.matchAll(TAG)) {
    const name = tag.replace(/^.*:/, '').toLowerCase();
    if (name === 'script') return 'it has a script in it';
    if (name === 'foreignobject') return 'it has a web page inside it (foreignObject)';
    for (const a of attributes.matchAll(ATTRIBUTE)) {
      const attribute = (a[1] ?? '').replace(/^.*:/, '').toLowerCase();
      const value = (a[2] ?? a[3] ?? '').trim();
      if (/^on[a-z]+$/.test(attribute)) return 'it has a script in it';
      if (attribute === 'href' && name !== 'a' && !value.startsWith('#') && !DRAWN_DATA.test(value))
        return 'it refers to something outside the file';
      const css = cssRefusal(value);
      if (css) return css;
    }
  }
  for (const m of text.matchAll(/<(?:\w+:)?style\b[^>]*>([\s\S]*?)<\/(?:\w+:)?style\s*>/gi)) {
    const css = (m[1] ?? '').replace(/<!\[CDATA\[|\]\]>/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    const refused = cssRefusal(css);
    if (refused) return refused;
    if (css.includes('@')) return 'its styles use an @ rule (@import, @font-face, @media)';
    for (const rule of css.matchAll(/([^{}]+)\{/g))
      for (const s of (rule[1] ?? '').split(','))
        if (!SELECTOR.test(s.trim()))
          return `its styles use a selector the renderer ignores ("${s.trim().slice(0, 40)}"), so its colours would be wrong`;
  }
  return undefined;
}

/** Text still set in a font: it is drawn with this machine's fonts, which may not be the brand's. */
const hasLiveText = (svg: string): boolean => /<(?:\w+:)?text[\s>]/i.test(withoutComments(svg));

// ---- measuring ---------------------------------------------------------------------------------------------

export interface Ink {
  /** Mean luminance of what is not transparent, each pixel by its opacity: 0 is black, 1 is white. */
  luminance: number;
  /** Nothing in it is see-through: the background is part of the picture, and was measured with it. */
  opaque: boolean;
}

/** Measures a PNG as the renderer writes it: 8-bit RGBA, not interlaced. Undefined: nothing visible in it. */
export function measureInk(png: Buffer): Ink | undefined {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (png[24] !== 8 || png[25] !== 6 || png[28] !== 0) throw new Error('not an 8-bit RGBA PNG');
  const parts: Buffer[] = [];
  for (let i = 8; i + 8 <= png.length;) {
    const length = png.readUInt32BE(i);
    if (png.toString('latin1', i + 4, i + 8) === 'IDAT')
      parts.push(png.subarray(i + 8, i + 8 + length));
    i += 12 + length;
  }
  const row = width * 4;
  const raw = inflateSync(Buffer.concat(parts), { maxOutputLength: (row + 1) * height });
  if (raw.length !== (row + 1) * height) throw new Error('a PNG cut short');
  let light = 0;
  let cover = 0;
  let clear = 0;
  let above = new Uint8Array(row);
  for (let y = 0; y < height; y++) {
    const from = y * (row + 1);
    const filter = raw[from];
    const line = new Uint8Array(raw.subarray(from + 1, from + 1 + row));
    for (let x = 0; x < row; x++) {
      const a = x >= 4 ? (line[x - 4] ?? 0) : 0;
      const b = above[x] ?? 0;
      const c = x >= 4 ? (above[x - 4] ?? 0) : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      line[x] = (line[x] ?? 0) + add;
    }
    for (let x = 0; x < row; x += 4) {
      const alpha = (line[x + 3] ?? 0) / 255;
      if (alpha < 0.98) clear++;
      cover += alpha;
      light +=
        (alpha *
          (0.2126 * (line[x] ?? 0) + 0.7152 * (line[x + 1] ?? 0) + 0.0722 * (line[x + 2] ?? 0))) /
        255;
    }
    above = line;
  }
  const pixels = width * height;
  if (cover < pixels * 0.0005) return undefined;
  return {
    luminance: Math.round((light / cover) * 1000) / 1000,
    opaque: clear < pixels * 0.002,
  };
}

// ---- the whole of it ---------------------------------------------------------------------------------------

export interface PreparedLogo {
  source: LogoSource;
  /** What goes on the slide: a PNG drawn from the vector file, or the PNG or JPEG as it came. */
  image: Buffer;
  width: number;
  height: number;
  /** Absent: it could not be measured, and no background is proposed. */
  ink?: Ink;
  liveText?: boolean;
}

export type LogoPreparer = (bytes: Buffer) => Promise<PreparedLogo>;

const NOT_A_LOGO =
  'a logo has to be an SVG, a PDF, a PNG or a JPEG. (An EPS cannot be read here: macOS no longer opens PostScript. Brand packs with an EPS usually have an SVG or a PDF too.)';

async function drawn(
  run: LogoRunner,
  kind: 'svg' | 'pdf' | 'image',
  bytes: Buffer,
  longSide: number,
): Promise<Buffer> {
  let r: { png?: string; error?: string; pages?: number };
  try {
    r = JSON.parse(await run(kind, bytes, longSide)) as typeof r;
  } catch {
    throw new LogoImageError(
      `the ${kind.toUpperCase()} could not be drawn: the renderer (macOS, in a sandbox) failed or took too long.`,
    );
  }
  if (r.error === 'pages')
    throw new LogoImageError(
      `the PDF has ${String(r.pages)} pages, and I do not choose one. Send one with only the logo.`,
    );
  if (r.error || !r.png)
    throw new LogoImageError(`the ${kind.toUpperCase()} could not be read: it may be damaged.`);
  return Buffer.from(r.png, 'base64');
}

/** Throws LogoImageError, whose message reads after "Not saved: ". */
export async function prepareLogo(
  bytes: Buffer,
  run: LogoRunner = sandboxed,
): Promise<PreparedLogo> {
  const source = sniffLogo(bytes);
  if (!source) throw new LogoImageError(NOT_A_LOGO);
  if (source === 'png' || source === 'jpeg') {
    const size = imageSize(bytes);
    if (!size) throw new LogoImageError(NOT_A_LOGO);
    // Kept as it is: drawn small only to be measured, and a failure there costs the proposal, not the logo.
    const ink = await drawn(run, 'image', bytes, 512)
      .then(measureInk)
      .catch(() => undefined);
    return { source, image: bytes, ...size, ...(ink ? { ink } : {}) };
  }
  if (bytes.length > MAX_VECTOR_BYTES)
    throw new LogoImageError(`the ${source.toUpperCase()} is larger than 5 MB.`);
  let input = bytes;
  let liveText = false;
  if (source === 'svg') {
    const svg = decode(bytes) ?? '';
    const refused = svgRefusal(svg);
    if (refused)
      throw new LogoImageError(
        `the SVG was not drawn, because ${refused}. If the brand pack has a PDF or a PNG, send that.`,
      );
    liveText = hasLiveText(svg);
    input = Buffer.from(svg.replace(DOCTYPE, ''), 'utf8');
  }
  const image = await drawn(run, source, input, VECTOR_LONG_SIDE);
  const size = imageSize(image);
  const ink = size && measureInk(image);
  if (!ink)
    throw new LogoImageError(`the ${source.toUpperCase()} draws nothing: the picture is empty.`);
  return { source, image, ...size, ink, ...(liveText ? { liveText } : {}) };
}
