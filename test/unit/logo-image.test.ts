import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  confined,
  LogoImageError,
  measureInk,
  prepareLogo,
  sandboxed,
  sniffLogo,
  svgRefusal,
  VECTOR_LONG_SIDE,
  type LogoRunner,
} from '../../src/events/logo-image.js';
import { imageSize } from '../../src/events/material.js';
import { proposeBackground } from '../../src/intake/logo.js';
import { halfInk, realPng } from '../support/png.js';

const NS = 'xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"';
const svg = (body: string, attributes = 'viewBox="0 0 400 100"'): string =>
  `<svg ${NS} ${attributes}>${body}</svg>`;
const buf = (s: string): Buffer => Buffer.from(s, 'utf8');
const never: LogoRunner = () => Promise.reject(new Error('the renderer was started'));

/** One page of 400 x 100 pt inside a larger sheet, with a blue bar and nothing else. */
const pdf = (pages = 1): Buffer => {
  const ink = '0.2 0.4 0.7 rg 10 10 100 50 re f';
  const kids = Array.from({ length: pages }, () => '3 0 R').join(' ');
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    `<</Type/Pages/Kids[${kids}]/Count ${String(pages)}>>`,
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 200]/CropBox[0 0 400 100]/Contents 4 0 R>>',
    `<</Length ${String(ink.length)}>>stream\n${ink}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const at = objects.map((o, i) => {
    const from = out.length;
    out += `${String(i + 1)} 0 obj${o} endobj\n`;
    return `${String(from).padStart(10, '0')} 00000 n \n`;
  });
  const xref = out.length;
  out += `xref\n0 5\n0000000000 65535 f \n${at.join('')}trailer<</Size 5/Root 1 0 R>>\nstartxref\n${String(xref)}\n%%EOF`;
  return Buffer.from(out, 'latin1');
};

describe('what a file is', () => {
  it('by its contents, not its name', () => {
    expect(sniffLogo(buf(svg('')))).toBe('svg');
    const illustrator = `\uFEFF<?xml version="1.0"?>\n<!-- made by x -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n${svg('')}`;
    expect(sniffLogo(buf(illustrator))).toBe('svg');
    expect(svgRefusal(illustrator)).toBeUndefined();
    expect(sniffLogo(pdf())).toBe('pdf');
    expect(sniffLogo(buf('<html><svg/></html>'))).toBeUndefined();
    expect(sniffLogo(buf('%!PS-Adobe-3.0 EPSF-3.0'))).toBeUndefined();
  });
  it('an EPS is refused, with what to send instead', async () => {
    await expect(prepareLogo(buf('%!PS-Adobe-3.0 EPSF-3.0'), never)).rejects.toThrow(
      /EPS cannot be read here.*SVG or a PDF/s,
    );
  });
});

describe('an SVG is refused before anything is drawn', () => {
  it.each([
    [
      'an external entity',
      `<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>${svg('<text>&x;</text>')}`,
      'entities',
    ],
    [
      'entities that grow',
      `<!DOCTYPE svg [<!ENTITY a "aa"><!ENTITY b "&a;&a;">]>${svg('')}`,
      'entities',
    ],
    ['an external subset of its own', `<!DOCTYPE svg [ %x; ]>${svg('')}`, 'entities'],
    ['a script', svg('<script>1</script>'), 'script'],
    ['a prefixed script', svg('<svg:script href="#a"/>'), 'script'],
    ['an event handler', svg('<rect onload="x()"/>'), 'script'],
    ['a web page', svg('<foreignObject><p/></foreignObject>'), 'foreignObject'],
    ['a remote image', svg('<image xlink:href="https://example.org/a.png"/>'), 'outside the file'],
    ['a local image', svg("<image href='file:///etc/a.png'/>"), 'outside the file'],
    ['an address in disguise', svg('<image href="&#104;ttps://example.org"/>'), 'outside the file'],
    ['a shape from elsewhere', svg('<use href="other.svg#a"/>'), 'outside the file'],
    ['an SVG inside', svg('<image href="data:image/svg+xml;base64,AA"/>'), 'outside the file'],
    ['a remote fill', svg('<rect fill="url(https://example.org/#a)"/>'), 'outside the file'],
    ['a remote style', svg('<rect style="fill:url(\'//example.org/#a\')"/>'), 'outside the file'],
    ['an import', svg('<style>@import "https://example.org/a.css";</style>'), '@ rule'],
    ['a stylesheet', `<?xml-stylesheet href="a.css"?>${svg('')}`, 'stylesheet'],
    [
      'a selector the renderer ignores',
      svg('<style>g>path.a{fill:red}</style>'),
      'colours would be wrong',
    ],
  ])('%s', async (_what, file, why) => {
    expect(svgRefusal(file)).toContain(why);
    await expect(prepareLogo(buf(file), never)).rejects.toThrow(LogoImageError);
    await expect(prepareLogo(buf(file), never)).rejects.toThrow(why);
  });
  it('what a brand pack holds is not', () => {
    expect(
      svgRefusal(
        svg(
          `<!-- <script/> --><metadata><r resource="https://example.org"/></metadata><style><![CDATA[.st0,.st1{fill:url(#g);} #i path{fill:#fff}]]></style><linearGradient id="g"/><a xlink:href="https://example.org"><use xlink:href="#p"/></a><image href="data:image/png;base64,AA"/>`,
        ),
      ),
    ).toBeUndefined();
  });
});

describe('the ink', () => {
  it('is measured where it is not transparent, by its opacity', () => {
    expect(measureInk(halfInk(40, 10, [0, 0, 0]))).toEqual({ luminance: 0, opaque: false });
    expect(measureInk(halfInk(40, 10, [255, 255, 255]))).toEqual({ luminance: 1, opaque: false });
    const faint = realPng(10, 10, (x) => (x < 5 ? [255, 255, 255, 51] : [0, 0, 0, 255]));
    expect(measureInk(faint)?.luminance).toBeCloseTo(1 / 6, 2);
    expect(measureInk(realPng(10, 10, () => [0, 0, 0, 0]))).toBeUndefined();
    expect(measureInk(realPng(10, 10, () => [255, 255, 255, 255]))?.opaque).toBe(true);
  });
  it('dark is proposed for light, white for dark, and a blue is only asked about', () => {
    const of = (rgb: number[]) => proposeBackground(measureInk(halfInk(40, 10, rgb)) ?? {});
    expect(of([20, 20, 30]).background).toBe('light');
    expect(of([250, 250, 250]).background).toBe('dark');
    const blue = of([55, 118, 171]);
    expect(blue.background).toBeUndefined();
    expect(blue.why).toContain('could go on either');
    const boxed = proposeBackground({ luminance: 0.95, opaque: true });
    expect(boxed.background).toBeUndefined();
    expect(boxed.why).toContain('no transparent background');
    expect(proposeBackground({}).background).toBeUndefined();
  });
});

describe('the renderer', () => {
  it('that fails, or draws nothing, saves nothing', async () => {
    await expect(prepareLogo(buf(svg('')), never)).rejects.toThrow('could not be drawn');
    const blank = realPng(20, 5, () => [0, 0, 0, 0]).toString('base64');
    await expect(
      prepareLogo(buf(svg('')), () => Promise.resolve(JSON.stringify({ png: blank }))),
    ).rejects.toThrow('draws nothing');
  });
  it('a PNG is kept byte for byte, even when it cannot be measured', async () => {
    const given = halfInk(40, 10, [0, 0, 0]);
    const r = await prepareLogo(given, never);
    expect(r.image.equals(given)).toBe(true);
    expect(r).toMatchObject({ source: 'png', width: 40, height: 10 });
    expect(r.ink).toBeUndefined();
  });
});

describe.runIf(process.platform === 'darwin')('the real renderer, in its sandbox', () => {
  it('draws an SVG in its own colours and shape, transparent where nothing is', async () => {
    const r = await prepareLogo(
      buf(svg('<style>.a{fill:#3776ab}</style><rect class="a" width="200" height="100"/>')),
    );
    expect(r).toMatchObject({ source: 'svg', width: VECTOR_LONG_SIDE, height: 600 });
    expect(VECTOR_LONG_SIDE).toBeGreaterThanOrEqual(1600);
    // The blue exactly: 0.2126 * 55 + 0.7152 * 118 + 0.0722 * 171, over 255.
    expect(r.ink).toEqual({ luminance: 0.425, opaque: false });
  });
  it('the long side is the tall one when it is taller', async () => {
    const r = await prepareLogo(buf(svg('<rect width="50" height="99"/>', 'viewBox="0 0 50 100"')));
    expect([r.width, r.height]).toEqual([1200, 2400]);
  });
  it("draws a PDF with the receipts' reader, to its crop box, transparent", async () => {
    const r = await prepareLogo(pdf());
    expect(r).toMatchObject({ source: 'pdf', width: 2400, height: 600 });
    expect(r.ink?.opaque).toBe(false);
    await expect(prepareLogo(pdf(2))).rejects.toThrow('2 pages');
  });
  it('says when the lettering is not outlines', async () => {
    const r = await prepareLogo(buf(svg('<text y="80" font-size="80">Abc</text>')));
    expect(r.liveText).toBe(true);
  });
  it('measures a PNG and a white one is white', async () => {
    const r = await prepareLogo(halfInk(60, 20, [255, 255, 255]));
    expect(r.ink?.luminance).toBeGreaterThan(0.98);
  });
  it('a hostile SVG handed straight to it, past every check, reaches nothing', async () => {
    let hits = 0;
    const server = createServer((_q, a) => {
      hits++;
      a.end('x');
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    const dir = mkdtempSync(join(tmpdir(), 'logo-'));
    const secret = join(dir, 'secret.png');
    writeFileSync(secret, halfInk(50, 50, [0, 255, 0]));
    const file = `<!DOCTYPE svg [<!ENTITY x SYSTEM "${url}/xxe">]>${svg(
      `<style>@import url(${url}/css);</style><script href="${url}/js"/><text y="50">&x;</text><image href="${url}/a.png" width="50" height="50"/><image x="300" href="file://${secret}" width="50" height="50"/>`,
    )}`;
    const out = JSON.parse(await sandboxed('svg', buf(file), 400)) as { png: string };
    const drawn = Buffer.from(out.png, 'base64');
    expect(imageSize(drawn)).toEqual({ width: 400, height: 100 });
    // The secret's green is nowhere in it: the renderer marks a missing image in red.
    expect(measureInk(drawn)?.luminance ?? 0).toBeLessThan(0.4);

    // The sandbox itself, with a program that does try.
    const probe = `ObjC.import('Foundation'); function run(argv) {
      const get = (u) => $.NSData.dataWithContentsOfURL($.NSURL.URLWithString(u)).isNil();
      const wrote = $.NSString.alloc.initWithString('x').writeToFileAtomicallyEncodingError(argv[2], false, 4, null);
      return JSON.stringify([get(argv[0]), get(argv[1]), !wrote]); }`;
    const target = join(dir, 'written');
    const blocked = await confined(
      [
        '/usr/bin/osascript',
        '-l',
        'JavaScript',
        '-e',
        probe,
        `${url}/probe`,
        `file://${secret}`,
        target,
      ],
      Buffer.alloc(0),
    );
    server.close();
    expect(JSON.parse(blocked)).toEqual([true, true, true]);
    expect(existsSync(target)).toBe(false);
    expect(hits).toBe(0);
    await expect(confined(['/bin/ls'], Buffer.alloc(0))).rejects.toThrow('stopped');
  });
});
