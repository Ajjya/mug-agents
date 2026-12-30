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
const send = async (s: Harness, id: number, caption: string, bytes: Buffer, asFile = false) => {
  s.api.files.set(`p${String(id)}`, bytes);
  await s.bot.handle({
    update_id: id,
    message: message(id, undefined, {
      ...(asFile
        ? { document: { file_id: `p${String(id)}`, mime_type: 'image/png' } }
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
    expect(await labels(s)).toEqual([
      'Save, for light backgrounds',
      'Save, for dark backgrounds',
      'Cancel',
    ]);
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
    expect(view.text).toContain('looks like the version for light backgrounds');
    await s.tap(2, id, { t: 'save', background: 'light' });
    const logo = (await org(s, SPROCKET))?.logoForLight;
    expect(readFileSync(join(s.root, logo?.path ?? '')).equals(drawn)).toBe(true);
    expect(logo?.original).toMatch(/logo-for-light-.*-original\.svg$/);
    expect(readFileSync(join(s.root, logo?.original ?? '')).equals(SVG)).toBe(true);
  });

  it('both versions: two fields, each asked once, neither touching the other', async () => {
    const s = await setup(drawing(halfInk(800, 200, [255, 255, 255])));
    await send(s, 1, `${SPROCKET} logo`, SVG, true);
    expect((await labels(s))[0]).toBe('Save, for dark backgrounds'); // proposed, so first
    await s.tap(2, (await last(s)).id, { t: 'save', background: 'dark' });
    let o = await org(s, SPROCKET);
    expect(o?.logoForDark).toBeDefined();
    expect(o?.logoForLight).toBeUndefined();
    expect((await last(s)).view.text).toContain('which is not stored: it stays blocked');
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
    expect((await last(blue)).view.text).toContain('I cannot tell which background it is for');
    // The old button, with no background, saves nothing.
    await blue.tap(2, (await last(blue)).id, { t: 'write' });
    expect((await last(blue)).state).toBe('pending');
    const square = await setup(drawing(halfInk(300, 300, [0, 0, 0])));
    await send(square, 1, `${SPROCKET} logo`, SVG, true);
    expect((await last(square)).view.text).toContain('Do you have a horizontal version?');
  });

  it('the 16 Dec name finds the group that was there', () => {
    const orgs = ['Java User Group Lisbon', 'Lisbon Python User Group', 'GDG Lisbon'].map(
      (name, i) => ({ _id: String(i), name }),
    );
    for (const written of ['python UG', 'Python Lisbon User Group', 'Lisbon Pyhton User Group'])
      expect(closestOrganisations(orgs, written)[0]?.name).toBe('Lisbon Python User Group');
  });
});
