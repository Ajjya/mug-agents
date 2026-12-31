import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { imageSize } from '../../src/events/material.js';
import { LOGO_PURPOSES } from '../../src/domain/organisation-logo.js';
import { fitted, isLogoCaption, nameInCaption, readCaption } from '../../src/intake/logo.js';
import { closestOrganisations } from '../../src/intake/note/guards.js';
import { buildIntake, message, msg, seed, type IntakeOptions } from '../support/intake-harness.js';
import { purposeInCaption } from '../../src/intake/logo-purpose.js';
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
        ? {
            document: {
              file_id: `p${String(id)}`,
              mime_type: 'image/png',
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
    const f = fitted(r, 'mainSlide');
    const { place } = LOGO_PURPOSES.mainSlide;
    expect(f.width).toBeLessThanOrEqual(place.width);
    expect(f.height).toBeLessThanOrEqual(place.height + 1e-9);
    expect(f.width / f.height).toBeCloseTo(r);
  });
});

describe('a logo sent to the bot', () => {
  it('named exactly, or by an alias, and wide: one tap, then it is on the organisation', async () => {
    const s = await setup();
    await send(s, 1, 'sprocket ug logo', png(800, 200), true);
    expect(await labels(s)).toEqual([
      'The main slide',
      'The venue card',
      'Talk slides, dark background',
      'Talk slides, light background',
      'Cancel',
    ]);
    expect((await org(s, SPROCKET))?.logos?.mainSlide).toBeUndefined();
    await s.tap(2, (await last(s)).id, { t: 'save', purpose: 'mainSlide' });
    const o = await org(s, SPROCKET);
    expect(o?.logos?.mainSlide?.aspectRatio).toBe(4);
    expect(readFileSync(join(s.root, o?.logos?.mainSlide?.path ?? '')).equals(png(800, 200))).toBe(
      true,
    );
    expect((await last(s)).view.text).toContain(
      `Saved as the logo of ${SPROCKET} for the main slide on Telegram.`,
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
    await s.tap(2, (await last(s)).id, { t: 'save', purpose: 'mainSlide' });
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
    await s.tap(12, (await last(s)).id, { t: 'save', purpose: 'mainSlide' });
    expect((await org(s, SPROCKET))?.logos?.mainSlide).toBeDefined();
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
    expect((await org(s, SPROCKET))?.logos?.mainSlide).toBeUndefined();
    await send(s, 3, `${SPROCKET} logo`, jpeg(640, 640));
    await s.tap(4, (await last(s)).id, { t: 'save', purpose: 'mainSlide' });
    const first = (await org(s, SPROCKET))?.logos?.mainSlide;
    expect(first?.aspectRatio).toBe(1);
    // A later one says what it replaces, and leaves the first file.
    s.clock.now = new Date(s.clock.now.getTime() + 60_000);
    await send(s, 5, `${SPROCKET} logo`, png(800, 200), true);
    expect((await last(s)).view.text).toContain(
      'Saving it for the main slide replaces the one saved',
    );
    await s.tap(6, (await last(s)).id, { t: 'save', purpose: 'mainSlide' });
    expect((await org(s, SPROCKET))?.logos?.mainSlide?.aspectRatio).toBe(4);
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
    await s.tap(2, id, { t: 'save', purpose: 'mainSlide' });
    const logo = (await org(s, SPROCKET))?.logos?.mainSlide;
    expect(readFileSync(join(s.root, logo?.path ?? '')).equals(drawn)).toBe(true);
    expect(logo?.original).toMatch(/logo-for-main-slide-.*-original\.svg$/);
    expect(readFileSync(join(s.root, logo?.original ?? '')).equals(SVG)).toBe(true);
  });

  const GREEN = halfInk(800, 200, [10, 200, 10]);

  it('the caption says whose and what for: saved, nothing asked', async () => {
    for (const caption of [
      `${SPROCKET} logo for the main slide`,
      `${SPROCKET} logo, main slide`,
      `Logo of the ${SPROCKET} for the opening slide`,
      `${SPROCKET} logo для главного слайда`,
    ]) {
      const s = await setup(drawing(GREEN));
      await send(s, 1, caption, SVG, true);
      const { state, view } = await last(s);
      expect(state).toBe('written');
      expect(view.actions).toEqual([]);
      expect(view.text).toContain('for the main slide');
      expect((await org(s, SPROCKET))?.logos?.mainSlide).toBeDefined();
      expect(s.api.sent).toHaveLength(1);
    }
  });

  it('a venue: "<name> venue logo" is the whole caption, a square one too, and it is said the card is dark', async () => {
    for (const caption of [
      'Marmalade Works venue logo',
      'Marmalade Works logo for the venue',
      'Venue logo: Marmalade Works',
    ]) {
      const s = await setup();
      await send(s, 1, caption, png(500, 500), true);
      const { state, view } = await last(s);
      expect(state).toBe('written');
      expect(view.text).toContain('for the venue card');
      expect(view.text).toContain('every event at their venue uses it');
      expect(view.text).toContain('The card is dark');
      const logos = (await org(s, 'Marmalade Works'))?.logos;
      expect(logos?.venue?.path).toMatch(/logo-for-venue-/);
      expect(logos?.mainSlide).toBeUndefined();
    }
  });

  it('no purpose: which slide, with the list, and one tap', async () => {
    const s = await setup(drawing(GREEN));
    await send(s, 1, `${SPROCKET} logo`, SVG, true);
    const { state, view, id } = await last(s);
    expect(state).toBe('pending');
    expect(view.text).toContain(
      'does not say what it is for. The ones there are: the main slide; the venue card; talk slides, dark background; talk slides, light background.',
    );
    expect(view.text).toContain('Which one is it for?');
    expect(await labels(s)).toEqual([
      'The main slide',
      'The venue card',
      'Talk slides, dark background',
      'Talk slides, light background',
      'Cancel',
    ]);
    // The old button, with no purpose, saves nothing.
    await s.tap(2, id, { t: 'write' });
    expect((await last(s)).state).toBe('pending');
    await s.tap(3, id, { t: 'save', purpose: 'mainSlide' });
    expect((await last(s)).state).toBe('written');
  });

  it.each([
    ['logo for a dark background', 'talkDark'],
    ['logo for the light background', 'talkLight'],
    ['logo на тёмном фоне', 'talkDark'],
    ['logo for talk slides, light background', 'talkLight'],
    // What it is put on, or what it looks like? Asked.
    ['dark logo', undefined],
    ['logo for a dark background and a light background', undefined],
  ])('the talk slides: "%s" is %s', (words, purpose) => {
    expect(purposeInCaption(`${SPROCKET} ${words}`).purpose).toBe(purpose);
  });

  it('a purpose that is not one: said, listed and asked, never taken for another', async () => {
    for (const [words, caption] of [
      ['closing slide', `${SPROCKET} logo for the closing slide`],
      ['dark version', `${SPROCKET} logo for dark version`],
      ['stickers', `${SPROCKET} logo for stickers`],
    ] as const) {
      const s = await setup(drawing(GREEN));
      await send(s, 1, caption, SVG, true);
      const { state, view } = await last(s);
      expect(state).toBe('pending');
      expect(view.text).toContain(`is for "${words}", which is not a purpose I know`);
      expect(view.text).toContain(
        'The ones there are: the main slide; the venue card; talk slides, dark background; talk slides, light background.',
      );
      expect((await org(s, SPROCKET))?.logos).toBeUndefined();
    }
  });

  it('two slides, or "not for" one: asked', async () => {
    for (const caption of [
      `${SPROCKET} logo for the main slide and for the closing slide`,
      `${SPROCKET} logo, not for the main slide`,
    ]) {
      const s = await setup(drawing(GREEN));
      await send(s, 1, caption, SVG, true);
      expect((await org(s, SPROCKET))?.logos).toBeUndefined();
      expect((await last(s)).state).toBe('pending');
    }
  });

  it('whose it is and what it is for are not mixed up', () => {
    const orgs = ['Marmalade Works', 'Main Slide Club', 'Lisbon Sprocket User Group'].map(
      (name, i) => ({ _id: String(i), name }) as never,
    );
    expect(readCaption('Logo for Marmalade Works', orgs)).toEqual({ name: 'Marmalade Works' });
    expect(readCaption('Main Slide Club logo', orgs)).toEqual({ name: 'Main Slide Club' });
    expect(readCaption('Logo for Marmalade Works for the main slide', orgs)).toEqual({
      name: 'Marmalade Works',
      purpose: 'mainSlide',
    });
    expect(readCaption('Sprocket Lisbon User Group logo for the main slide', orgs)).toEqual({
      name: 'Sprocket Lisbon User Group',
      purpose: 'mainSlide',
    });
  });

  it('a name to confirm, then saved with no second question; a square one still asks for its shape', async () => {
    const s = await setup(drawing(GREEN));
    await send(s, 1, 'Sprocket Lisbon User Group logo for the main slide', SVG, true);
    expect((await last(s)).view.text).toContain(`Is this ${SPROCKET}?`);
    await s.tap(2, (await last(s)).id, { t: 'yes', candidate: 0 });
    expect((await last(s)).state).toBe('written');
    const square = await setup(drawing(halfInk(300, 300, [0, 0, 0])));
    await send(square, 1, `${SPROCKET} logo for the main slide`, SVG, true);
    expect((await last(square)).state).toBe('pending');
    expect((await last(square)).view.text).not.toContain('Which one');
    expect(await labels(square)).toEqual([
      'Yes, I will send it',
      'Save this one, for the main slide',
      'Cancel',
    ]);
  });

  it('the text with no picture is still told so, purpose and all', async () => {
    const s = await setup();
    await s.bot.handle(msg(1, `${SPROCKET} logo for the main slide`));
    expect(s.api.sent.at(-1)?.text).toContain('No picture came with this');
  });

  it('the 16 Dec name finds the group that was there', () => {
    const orgs = ['Java User Group Lisbon', 'Lisbon Python User Group', 'GDG Lisbon'].map(
      (name, i) => ({ _id: String(i), name }),
    );
    for (const written of ['python UG', 'Python Lisbon User Group', 'Lisbon Pyhton User Group'])
      expect(closestOrganisations(orgs, written)[0]?.name).toBe('Lisbon Python User Group');
  });
});
