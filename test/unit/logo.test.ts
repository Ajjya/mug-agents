import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { imageSize } from '../../src/events/material.js';
import { fitted, isLogoCaption, nameInCaption, SLOT } from '../../src/intake/logo.js';
import { closestOrganisations } from '../../src/intake/note/guards.js';
import { buildIntake, message, msg, seed, type IntakeOptions } from '../support/intake-harness.js';
import { halfInk } from '../support/png.js';

/** M12: an organisation's logo, through the bot, with its name as the caption. */

const png = (width: number, height: number): Buffer => {
  const b = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(b);
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
};
/** A JPEG's headers: an APP0 of no interest, then the frame's size. */
const jpeg = (width: number, height: number): Buffer => {
  const b = Buffer.from('ffd8ffe000040000ffc0000b0800000000010111000000000000', 'hex');
  b.writeUInt16BE(height, 13);
  b.writeUInt16BE(width, 15);
  return b;
};
type Harness = Awaited<ReturnType<typeof buildIntake>>;

const setup = async (o: IntakeOptions = {}): Promise<Harness> => {
  const s = await buildIntake(o);
  for (const [name, aliases] of [
    ['Lisbon Sprocket User Group', ['sprocket UG']],
    ['Lisbon Cog Collective', []],
    ['Marmalade Works', []],
  ] as const)
    await seed(() =>
      s.organisations.insert({
        name,
        kind: 'user_group',
        contacts: [],
        history: [],
        aliases: [...aliases],
      }),
    );
  return s;
};
const send = async (
  s: Harness,
  id: number,
  caption: string,
  bytes: Buffer,
  asFile = false,
  fileName?: string,
) => {
  s.api.files.set(`p${String(id)}`, bytes);
  await s.bot.handle({
    update_id: id,
    message: message(id, undefined, {
      ...(asFile
        ? {
            document: {
              file_id: `p${String(id)}`,
              mime_type: 'image/png',
              ...(fileName ? { file_name: fileName } : {}),
            },
          }
        : { photo: [{ file_id: `p${String(id)}` }] }),
      ...(caption ? { caption } : {}),
    }),
  });
};
const last = async (s: Harness) => {
  const p = (await s.all()).at(-1);
  if (!p) throw new Error('nothing proposed');
  return { id: p._id, state: p.state, view: await s.intake.view(p) };
};
const labels = async (s: Harness) => (await last(s)).view.actions.flat().map((a) => a.label);
const org = async (s: Harness, name: string) =>
  (await s.organisations.findMany({ limit: 50 })).items.find((o) => o.name === name);
const SPROCKET = 'Lisbon Sprocket User Group';

describe('the caption', () => {
  it.each([
    ['Sprocket Lisbon User Group logo', 'Sprocket Lisbon User Group'],
    ['Logo of the Sprocket UG', 'Sprocket UG'],
    ["Here's the Sprocket UG's logo, for February", 'Sprocket UG'],
    ['Logo: Marmalade Works', 'Marmalade Works'],
    ['logo', undefined],
  ])('%s', (caption, name) => {
    expect(isLogoCaption(caption)).toBe(true);
    expect(nameInCaption(caption)).toBe(name);
  });
  it('a receipt or a photo of someone is not a logo', () => {
    expect(isLogoCaption('receipt for the logo stickers')).toBe(false);
    expect(isLogoCaption('photo of Ana in the logo shirt')).toBe(false);
  });
});

describe('the shape', () => {
  it('is read from the file, PNG or JPEG', () => {
    expect(imageSize(png(640, 320))).toEqual({ width: 640, height: 320 });
    expect(imageSize(jpeg(300, 200))).toEqual({ width: 300, height: 200 });
    expect(imageSize(Buffer.from('<svg/>'))).toBeUndefined();
  });
  it.each([0.5, 1, 2, 3.9, 8])('ratio %d fits inside the place and keeps its shape', (r) => {
    const f = fitted(r);
    expect(f.width).toBeLessThanOrEqual(SLOT.width);
    expect(f.height).toBeLessThanOrEqual(SLOT.height + 1e-9);
    expect(f.width / f.height).toBeCloseTo(r);
  });
});

describe('a logo sent to the bot', () => {
  it('named exactly, or by an alias, and wide: one tap, then it is on the organisation', async () => {
    const s = await setup();
    await send(s, 1, 'sprocket ug logo', png(800, 200), true);
    expect(await labels(s)).toEqual(['For light background', 'For dark background', 'Cancel']);
    expect((await org(s, SPROCKET))?.logoForLight).toBeUndefined();
    await s.tap(2, (await last(s)).id, { t: 'save', background: 'light' });
    const o = await org(s, SPROCKET);
    expect(o?.logoForLight?.aspectRatio).toBe(4);
    expect(readFileSync(join(s.root, o?.logoForLight?.path ?? '')).equals(png(800, 200))).toBe(
      true,
    );
    expect((await last(s)).view.text).toContain(
      `Saved as the logo of ${SPROCKET} for light backgrounds on Telegram.`,
    );
    expect(s.organisations.ledger.entries.at(-1)?.changes[0]?.source).toMatchObject({
      kind: 'note',
      quote: 'sprocket ug logo',
    });
    expect([s.read, s.extracted]).toEqual([[], []]); // no receipt reading, no model
  });

  it('not named exactly: "is this the closest?" comes first, and nothing is ever created', async () => {
    const s = await setup();
    const before = await s.organisations.count();
    await send(s, 1, 'Sprocket Lisbon User Group logo', png(800, 200), true);
    expect((await last(s)).view.text).toContain(`Is this ${SPROCKET}?`);
    expect(await labels(s)).toEqual([`Yes, ${SPROCKET}`, 'No', 'Cancel']);
    // Write is refused while it is open which one it is.
    await s.tap(2, (await last(s)).id, { t: 'save', background: 'light' });
    expect((await last(s)).state).toBe('pending');
    // No: the next closest, then an end that says what to do.
    await s.tap(3, (await last(s)).id, { t: 'no', candidate: 0 });
    expect((await last(s)).view.text).toContain('Is this Lisbon Cog Collective?');
    await s.tap(4, (await last(s)).id, { t: 'no', candidate: 0 });
    while ((await last(s)).state === 'pending')
      await s.tap(5, (await last(s)).id, { t: 'no', candidate: 0 });
    expect((await last(s)).view.text).toContain('I do not create one from a logo');
    // Yes: that one.
    await send(s, 10, 'Sprocket Lisbon User Group logo', png(800, 200), true);
    await s.tap(11, (await last(s)).id, { t: 'yes', candidate: 0 });
    await s.tap(12, (await last(s)).id, { t: 'save', background: 'light' });
    expect((await org(s, SPROCKET))?.logoForLight).toBeDefined();
    expect(await s.organisations.count()).toBe(before);
  });

  it('square: says it will not fill the place and asks for a horizontal one; kept only if told to', async () => {
    const s = await setup();
    await send(s, 1, `${SPROCKET} logo`, jpeg(640, 640));
    const { view } = await last(s);
    expect(view.text).toContain('roughly square');
    expect(view.text).toContain('26% of the width (1.18 × 1.18 in');
    expect(view.text).toContain('never stretched or cropped');
    expect(view.text).toContain('Do you have a horizontal version?');
    expect(view.text).toContain('As a file');
    await s.tap(2, (await last(s)).id, { t: 'no', candidate: 0 });
    expect((await last(s)).view.text).toContain(`"${SPROCKET} logo" as its caption`);
    expect((await org(s, SPROCKET))?.logoForLight).toBeUndefined();
    await send(s, 3, `${SPROCKET} logo`, jpeg(640, 640));
    await s.tap(4, (await last(s)).id, { t: 'save', background: 'light' });
    const first = (await org(s, SPROCKET))?.logoForLight;
    expect(first?.aspectRatio).toBe(1);
    // A later one says what it replaces, and leaves the first file.
    s.clock.now = new Date(s.clock.now.getTime() + 60_000);
    await send(s, 5, `${SPROCKET} logo`, png(800, 200), true);
    expect((await last(s)).view.text).toContain(
      'Saving it for light backgrounds replaces the one saved',
    );
    await s.tap(6, (await last(s)).id, { t: 'save', background: 'light' });
    expect((await org(s, SPROCKET))?.logoForLight?.aspectRatio).toBe(4);
    expect(existsSync(join(s.root, first?.path ?? ''))).toBe(true);
  });

  it('what cannot be matched is said: the text on its own, the picture on its own, no name, not a picture', async () => {
    const s = await setup();
    await s.bot.handle(msg(1, 'Sprocket Lisbon User Group logo'));
    expect(s.api.sent.at(-1)?.text).toContain('No picture came with this');
    expect(await s.all()).toEqual([]);
    expect(s.extracted).toEqual([]);
    // A note that only mentions a logo is still a note.
    await s.bot.handle(msg(2, 'they will send the Sprocket UG logo'));
    expect(s.extracted).toHaveLength(1);
    await send(s, 3, '', jpeg(640, 640));
    expect((await last(s)).view.text).toContain('send it again with a caption in the same message');
    await send(s, 4, 'logo', png(9, 9), true);
    expect(s.api.sent.at(-1)?.text).toContain('does not say whose logo');
    await send(s, 5, 'sprocket ug logo', Buffer.from('%!PS-Adobe-3.0'), true);
    expect(s.api.sent.at(-1)?.text).toContain('an SVG, a PDF, a PNG or a JPEG');
    await send(s, 6, 'Zyx logo', png(9, 9), true);
    expect(s.api.sent.at(-1)?.text).toContain('no stored organisation is "Zyx"');
  });

  const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
  const drawing = (png: Buffer): IntakeOptions => ({
    logoRunner: () => Promise.resolve(JSON.stringify({ png: png.toString('base64') })),
  });

  it('an SVG: the PNG drawn from it goes on the slide, the SVG is kept beside it', async () => {
    const drawn = halfInk(800, 200, [10, 10, 10]);
    const s = await setup(drawing(drawn));
    await send(s, 1, `${SPROCKET} logo`, SVG, true);
    const { view, id } = await last(s);
    expect(view.text).toContain('800 × 200 pixels (4.00 : 1), drawn from the SVG');
    expect(view.text).toContain('it fills its place');
    expect(view.text).toContain('it looks made for a light background');
    await s.tap(2, id, { t: 'save', background: 'light' });
    const logo = (await org(s, SPROCKET))?.logoForLight;
    expect(readFileSync(join(s.root, logo?.path ?? '')).equals(drawn)).toBe(true);
    expect(logo?.original).toMatch(/logo-for-light-.*-original\.svg$/);
    expect(readFileSync(join(s.root, logo?.original ?? '')).equals(SVG)).toBe(true);
    // The opening takes the other version, always.
    expect((await last(s)).view.text).toContain(
      'takes the one for dark backgrounds, which is not stored: it stays blocked',
    );
  });

  it('both versions: two fields, each asked once, neither touching the other', async () => {
    const s = await setup(drawing(halfInk(800, 200, [255, 255, 255])));
    await send(s, 1, `${SPROCKET} logo`, SVG, true);
    expect((await labels(s))[0]).toBe('For dark background'); // proposed, so first
    await s.tap(2, (await last(s)).id, { t: 'save', background: 'dark' });
    let o = await org(s, SPROCKET);
    expect(o?.logoForDark).toBeDefined();
    expect(o?.logoForLight).toBeUndefined();
    expect((await last(s)).view.text).toContain('No slide needs it now'); // the opening takes this one
    // The answer decides, not the measure.
    s.clock.now = new Date(s.clock.now.getTime() + 60_000);
    await send(s, 3, `${SPROCKET} logo`, SVG, true);
    await s.tap(4, (await last(s)).id, { t: 'save', background: 'light' });
    const dark = o?.logoForDark;
    o = await org(s, SPROCKET);
    expect(o?.logoForLight).toBeDefined();
    expect(o?.logoForDark).toEqual(dark);
  });

  it('a mid-tone is asked about with no proposal, and a square SVG by what was drawn', async () => {
    const blue = await setup(drawing(halfInk(800, 200, [55, 118, 171])));
    await send(blue, 1, `${SPROCKET} logo`, SVG, true);
    expect((await last(blue)).view.text).toContain('could go on either background');
    // The old button, with no background, saves nothing.
    await blue.tap(2, (await last(blue)).id, { t: 'write' });
    expect((await last(blue)).state).toBe('pending');
    const square = await setup(drawing(halfInk(300, 300, [0, 0, 0])));
    await send(square, 1, `${SPROCKET} logo`, SVG, true);
    expect((await last(square)).view.text).toContain('Do you have a horizontal version?');
  });

  const DARK_INK = halfInk(800, 200, [10, 10, 10]);
  const WHITE_INK = halfInk(800, 200, [255, 255, 255]);
  const BLUE = halfInk(800, 200, [55, 118, 171]);

  it('a caption that agrees with the picture: saved, nothing asked, nothing to correct', async () => {
    for (const caption of [
      `${SPROCKET} logo for dark background`,
      `${SPROCKET} logo on dark`,
      `${SPROCKET} logo для тёмного фона`,
    ]) {
      const s = await setup(drawing(WHITE_INK));
      await send(s, 1, caption, SVG, true);
      const { state, view } = await last(s);
      expect(state).toBe('written');
      expect(view.actions).toEqual([]);
      expect(view.text).toContain('for dark backgrounds');
      expect(view.text).not.toContain('I read');
      expect((await org(s, SPROCKET))?.logoForDark).toBeDefined();
      expect((await org(s, SPROCKET))?.logoForLight).toBeUndefined();
      expect(s.api.sent).toHaveLength(1);
    }
  });

  it('a caption that disagrees: both are shown, nothing is saved until it is answered', async () => {
    const s = await setup(drawing(DARK_INK));
    await send(s, 1, `${SPROCKET} logo for dark background`, SVG, true);
    const { state, view, id } = await last(s);
    expect(state).toBe('pending');
    expect(view.text).toContain('You said for a dark background, but this is mostly dark ink');
    expect(view.text).toContain('Which is it?');
    expect(await labels(s)).toEqual(['For light background', 'For dark background', 'Cancel']);
    expect((await org(s, SPROCKET))?.logoForDark).toBeUndefined();
    await s.tap(2, id, { t: 'save', background: 'light' });
    expect((await org(s, SPROCKET))?.logoForLight).toBeDefined();
    expect((await last(s)).view.actions).toEqual([]);
  });

  it('a mid-tone: the caption is enough, and it says it could not be checked', async () => {
    const s = await setup(drawing(BLUE));
    await send(s, 1, `${SPROCKET} logo for light background`, SVG, true);
    const { state, view } = await last(s);
    expect(state).toBe('written');
    expect(view.text).toContain('I went by your caption, which I could not check');
  });

  it('a bare word is the background, said, and corrected in one tap, which puts back what it replaced', async () => {
    const s = await setup(drawing(BLUE));
    await send(s, 1, `${SPROCKET} logo for dark background`, SVG, true);
    const before = (await org(s, SPROCKET))?.logoForDark;
    s.clock.now = new Date(s.clock.now.getTime() + 60_000);
    await send(s, 2, `${SPROCKET} logo dark`, SVG, true);
    const { view, id } = await last(s);
    expect(view.text).toContain('You wrote "dark", which I read as for a dark background');
    expect(await labels(s)).toEqual(['No, for light background']);
    expect(s.api.sent.at(-1)?.keyboard).toBeDefined();
    expect((await org(s, SPROCKET))?.logoForDark?.path).not.toBe(before?.path);
    await s.tap(3, id, { t: 'save', background: 'light' });
    const o = await org(s, SPROCKET);
    expect(o?.logoForDark).toEqual(before);
    expect(o?.logoForLight?.path).toContain('logo-for-light-');
    expect((await last(s)).view.text).toContain('for light backgrounds');
    // Once: there is no button left, and an old one does nothing.
    expect((await last(s)).view.actions).toEqual([]);
    await s.tap(4, id, { t: 'save', background: 'dark' });
    expect((await org(s, SPROCKET))?.logoForDark).toEqual(before);
  });

  it('a correction with nothing replaced leaves that version empty, and never undoes a later one', async () => {
    const s = await setup(drawing(BLUE));
    await send(s, 1, `${SPROCKET} logo, light`, SVG, true);
    const first = (await last(s)).id;
    await s.tap(2, first, { t: 'save', background: 'dark' });
    expect((await org(s, SPROCKET))?.logoForLight).toBeUndefined();
    expect((await org(s, SPROCKET))?.logoForDark).toBeDefined();
    const later = await setup(drawing(BLUE));
    await send(later, 1, `${SPROCKET} logo light`, SVG, true);
    const old = (await last(later)).id;
    later.clock.now = new Date(later.clock.now.getTime() + 60_000);
    await send(later, 2, `${SPROCKET} logo for light background`, SVG, true);
    const kept = await org(later, SPROCKET);
    await later.tap(3, old, { t: 'save', background: 'dark' });
    expect(await org(later, SPROCKET)).toEqual(kept);
    expect((await later.intake.get(old))?.state).toBe('written');
  });

  it("the file's name is a hint: enough only with the measure, and never over the caption", async () => {
    const agrees = await setup(drawing(WHITE_INK));
    await send(agrees, 1, `${SPROCKET} logo`, SVG, true, 'x-logo-reverse.svg');
    expect((await last(agrees)).view.text).toContain('The file\'s name says "-reverse"');
    expect(await labels(agrees)).toEqual(['No, for light background']);
    const unsure = await setup(drawing(BLUE));
    await send(unsure, 1, `${SPROCKET} logo`, SVG, true, 'x-logo-horizontal-dark.svg');
    expect((await last(unsure)).state).toBe('pending');
    expect((await labels(unsure))[0]).toBe('For dark background');
    const against = await setup(drawing(DARK_INK));
    await send(against, 1, `${SPROCKET} logo`, SVG, true, 'x-logo-horizontal-dark.svg');
    expect((await last(against)).view.text).toContain('but this is mostly dark ink');
    const caption = await setup(drawing(DARK_INK));
    await send(caption, 1, `${SPROCKET} logo on light`, SVG, true, 'x-dark.svg');
    expect((await org(caption, SPROCKET))?.logoForLight).toBeDefined();
  });

  it('a name to confirm, then saved with no second question; a square one still asks for its shape', async () => {
    const s = await setup(drawing(DARK_INK));
    await send(s, 1, 'Sprocket Lisbon User Group logo for light background', SVG, true);
    expect((await last(s)).view.text).toContain(`Is this ${SPROCKET}?`);
    await s.tap(2, (await last(s)).id, { t: 'yes', candidate: 0 });
    expect((await last(s)).state).toBe('written');
    const square = await setup(drawing(halfInk(300, 300, [0, 0, 0])));
    await send(square, 1, `${SPROCKET} logo for light background`, SVG, true);
    expect((await last(square)).state).toBe('pending');
    expect(await labels(square)).toEqual([
      'Yes, I will send it',
      'Save this one, for light background',
      'Cancel',
    ]);
  });

  it('the 16 Dec name finds the group that was there', () => {
    const orgs = ['Java User Group Lisbon', 'Lisbon Python User Group', 'GDG Lisbon'].map(
      (name, i) => ({ _id: String(i), name }),
    );
    for (const written of ['python UG', 'Python Lisbon User Group', 'Lisbon Pyhton User Group'])
      expect(closestOrganisations(orgs, written)[0]?.name).toBe('Lisbon Python User Group');
  });
});
