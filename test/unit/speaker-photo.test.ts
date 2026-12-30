import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { NotePayload } from '../../src/domain/proposal.schema.js';
import { buildIntake, message, msg, NULLS, seed } from '../support/intake-harness.js';

/** M12: the organiser sends a speaker's photo to the bot, with the note about them as its caption. */

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('a face')]);
type Harness = Awaited<ReturnType<typeof buildIntake>>;

const send = async (s: Harness, id: number, caption?: string, bytes = JPEG): Promise<void> => {
  s.api.files.set(`p${String(id)}`, bytes);
  await s.bot.handle({
    update_id: id,
    message: message(id, undefined, {
      photo: [{ file_id: `p${String(id)}` }],
      ...(caption ? { caption } : {}),
    }),
  });
};
const payload = async (s: Harness): Promise<NotePayload> =>
  (await s.all()).at(-1)?.payload as NotePayload;
/** Answers the event question if asked, ticks everything (or `only`) and presses Write. */
const write = async (s: Harness, only?: string): Promise<void> => {
  const id = (await s.all()).at(-1)?._id ?? '';
  if ((await payload(s)).choosingEvent) await s.tap(90, id, { t: 'yes', candidate: 0 });
  for (const [field, f] of (await payload(s)).fields.entries())
    if (!only || f.key === only) await s.tap(91 + field, id, { t: 'toggle', field, to: true });
  await s.tap(99, id, { t: 'write' });
};
const talks = async (s: Harness) => (await s.admin.find(s.feb._id)).speakers ?? [];

describe("a speaker's photo, through the bot", () => {
  const CAPTION = 'Speaker Ana Ferreira for February, confirmed';
  const X = { ...NULLS, speaker_name: 'Ana Ferreira', speaker_confirmed: 'confirmed' };

  it('comes with the speaker: nothing is stored before Write, then it is on their talk', async () => {
    const s = await buildIntake({ extraction: X });
    await send(s, 1, CAPTION);
    expect(s.extracted).toEqual([CAPTION]);
    expect(s.read).toEqual([]); // never read as a receipt
    expect(await talks(s)).toEqual([]);
    await write(s);
    const [t] = await talks(s);
    expect(t?.photo?.source).toContain('sent by the organiser to the bot');
    expect(t?.photo?.path).toMatch(new RegExp(`^private/events/${s.feb._id}/photos/`));
    expect(readFileSync(join(s.root, t?.photo?.path ?? '')).equals(JPEG)).toBe(true);
  });

  it('later, by name alone, for a speaker already on the event; the first photo is said to be replaced', async () => {
    const s = await buildIntake({ extraction: X });
    await send(s, 1, CAPTION);
    await write(s);
    const first = (await talks(s))[0]?.photo?.path ?? '';
    s.clock.now = new Date(s.clock.now.getTime() + 60_000);
    await send(s, 2, 'Ana Ferreira');
    const photo = (await payload(s)).fields.find((f) => f.key === 'speakerPhoto');
    expect(photo?.replaces).toContain('the one stored');
    await write(s, 'speakerPhoto');
    expect(await talks(s)).toHaveLength(1);
    expect(existsSync(join(s.root, first))).toBe(true);
  });

  it('left unticked it is not stored; ticked without its new speaker it is said to be skipped', async () => {
    const s = await buildIntake({ extraction: X });
    await send(s, 1, CAPTION);
    await write(s, 'speaker');
    expect((await talks(s))[0]?.photo).toBeUndefined();
    const other = await buildIntake({ extraction: X });
    await send(other, 1, CAPTION);
    await write(other, 'speakerPhoto');
    expect(await talks(other)).toEqual([]);
    expect((await other.all())[0]?.result?.skipped.join()).toContain('photo');
  });

  it('a caption that names nobody: the photo is not taken, and that is said', async () => {
    const s = await buildIntake();
    await send(s, 1, 'photo of the speaker for February');
    const id = (await s.all())[0]?._id ?? '';
    if ((await payload(s)).choosingEvent) await s.tap(2, id, { t: 'yes', candidate: 0 });
    expect((await payload(s)).notes.join()).toContain('names no one speaker');
    expect((await payload(s)).fields).toEqual([]);
  });

  it('a picture with no caption, or a receipt with one, is still a receipt', async () => {
    const s = await buildIntake();
    await seed(() =>
      s.speakers.insert({
        name: 'Ana Ferreira',
        emails: [],
        handles: {},
        topics: [],
        links: {},
        perEvent: [],
      }),
    );
    await send(s, 1);
    await send(s, 2, 'dinner with Ana Ferreira, 40 €');
    await send(s, 3, 'drinks');
    expect((await s.all()).map((p) => p.producer)).toEqual(['receipt', 'receipt', 'receipt']);
    await s.bot.handle(msg(4, '/help'));
    expect(s.api.last()).toContain("speaker's photo");
  });
});
