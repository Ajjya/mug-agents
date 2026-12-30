import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LogoPayload, NotePayload, Proposal } from '../../src/domain/proposal.schema.js';
import {
  REMOVED_LOG,
  renderStaged,
  stagedFiles,
  stageFile,
  STAGING,
  sweepStaged,
  whyGone,
  type StagedKind,
} from '../../src/events/staging.js';
import {
  buildIntake,
  message,
  NULLS,
  seed,
  type IntakeOptions,
} from '../support/intake-harness.js';
import { halfInk } from '../support/png.js';

/** Staged files: moved when written, removed by age when not (never a receipt), and a removal says so afterwards. */

const DAY = 86_400_000;
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('a face')]);
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(16)]);
const PDF = Buffer.from('%PDF-1.4 a receipt');
const ORG = 'Marmalade Works';
const X = { ...NULLS, speaker_name: 'Ana Ferreira', speaker_confirmed: 'confirmed' };
type Harness = Awaited<ReturnType<typeof buildIntake>>;

const setup = async (o: IntakeOptions = {}): Promise<Harness> => {
  const s = await buildIntake(o);
  await seed(() =>
    s.organisations.insert({
      name: ORG,
      kind: 'user_group',
      contacts: [],
      history: [],
      aliases: [],
    }),
  );
  return s;
};
const send = async (s: Harness, id: number, bytes: Buffer, caption?: string, asFile = false) => {
  s.api.files.set(`f${String(id)}`, bytes);
  await s.bot.handle({
    update_id: id,
    message: message(id, undefined, {
      ...(asFile
        ? { document: { file_id: `f${String(id)}`, mime_type: 'image/png' } }
        : { photo: [{ file_id: `f${String(id)}` }] }),
      ...(caption ? { caption } : {}),
    }),
  });
  const p = (await s.all()).at(-1);
  if (!p) throw new Error('nothing proposed');
  return p;
};
const logo = (s: Harness, id: number, caption = `${ORG} logo`) =>
  send(s, id, halfInk(800, 200, [10, 10, 10]), caption, true);
const inDir = (s: Harness, kind: StagedKind): string[] => {
  const dir = join(s.root, STAGING[kind].dir);
  return existsSync(dir) ? readdirSync(dir) : [];
};
const org = async (s: Harness) => (await s.organisations.findMany({ limit: 5 })).items[0];
const later = (s: Harness, days: number): Date => new Date(s.clock.now.getTime() + days * DAY);
const sweep = async (s: Harness, now: Date) => sweepStaged(await s.all(), { root: s.root, now });
const list = async (s: Harness, now: Date) => stagedFiles(await s.all(), { root: s.root, now });
const fileOf = (p: Proposal): string => (p.payload as LogoPayload).file;

describe('written: the file moves, and nothing is left in staging', () => {
  it('a logo: the proposal holds where it went', async () => {
    const s = await setup();
    const p = await logo(s, 1);
    expect(inDir(s, 'logo')).toHaveLength(1);
    await s.tap(2, p._id, { t: 'save', background: 'light' });
    expect(inDir(s, 'logo')).toEqual([]);
    const stored = (await org(s))?.logoForLight?.path ?? '';
    expect(existsSync(join(s.root, stored))).toBe(true);
    expect(fileOf((await s.intake.get(p._id)) as Proposal)).toBe(stored);
  });

  it('the same logo sent twice is two files: saving one leaves the other its own', async () => {
    const s = await setup();
    const a = await logo(s, 1);
    const b = await logo(s, 2);
    expect(inDir(s, 'logo')).toHaveLength(2);
    await s.tap(3, a._id, { t: 'save', background: 'light' });
    await s.tap(4, b._id, { t: 'save', background: 'dark' });
    expect((await org(s))?.logoForDark).toBeDefined();
    expect(inDir(s, 'logo')).toEqual([]);
  });

  it('a logo whose organisation is not updated goes back, and Save works the next time', async () => {
    const s = await setup();
    const p = await logo(s, 1);
    const real = s.organisations.updateWithRetry.bind(s.organisations);
    s.organisations.updateWithRetry = () => Promise.reject(new Error('the database went away'));
    await s.tap(2, p._id, { t: 'save', background: 'light' });
    expect((await s.intake.get(p._id))?.state).toBe('pending');
    expect(inDir(s, 'logo')).toHaveLength(1);
    s.organisations.updateWithRetry = real;
    await s.tap(3, p._id, { t: 'save', background: 'light' });
    expect((await org(s))?.logoForLight).toBeDefined();
  });

  const writeNote = async (s: Harness, id: string, only?: string): Promise<void> => {
    const n = async () => (await s.intake.get(id))?.payload as NotePayload;
    if ((await n()).choosingEvent) await s.tap(90, id, { t: 'yes', candidate: 0 });
    for (const [field, f] of (await n()).fields.entries())
      if (!only || f.key === only) await s.tap(91 + field, id, { t: 'toggle', field, to: true });
    await s.tap(99, id, { t: 'write' });
  };
  const CAPTION = 'Speaker Ana Ferreira for February, confirmed';

  it("a speaker's photo", async () => {
    const s = await setup({ extraction: X });
    const p = await send(s, 1, JPEG, CAPTION);
    expect(inDir(s, 'photo')).toEqual([`${p._id}.jpg`]);
    await writeNote(s, p._id);
    expect(inDir(s, 'photo')).toEqual([]);
    const photo = (await s.admin.find(s.feb._id)).speakers?.[0]?.photo;
    expect(readFileSync(join(s.root, photo?.path ?? '')).equals(JPEG)).toBe(true);
  });

  it('a photo left unticked is the only copy: the note is written, the file stays its 30 days', async () => {
    const s = await setup({ extraction: X });
    const p = await send(s, 1, JPEG, CAPTION);
    await writeNote(s, p._id, 'speaker');
    const done = await s.intake.get(p._id);
    expect(done?.state).toBe('written');
    const at = (days: number) => new Date(new Date(done?.updatedAt ?? '').getTime() + days * DAY);
    expect((await sweep(s, at(29))).removed).toEqual([]);
    expect(inDir(s, 'photo')).toHaveLength(1);
    expect((await sweep(s, at(31))).removed).toHaveLength(1);
  });

  it('a photo whose event is not updated goes back', async () => {
    const s = await setup({ extraction: X });
    const p = await send(s, 1, JPEG, CAPTION);
    s.admin.patch = () => Promise.reject(new Error('the database went away'));
    await writeNote(s, p._id);
    expect(inDir(s, 'photo')).toEqual([`${p._id}.jpg`]);
  });
});

describe('never written: by age, and a receipt never', () => {
  it('cancelled: a logo goes 30 days after, not before', async () => {
    const s = await setup();
    const p = await logo(s, 1);
    await s.tap(2, p._id, { t: 'cancel' });
    const settled = new Date((await s.intake.get(p._id))?.updatedAt ?? '');
    const at = (days: number) => new Date(settled.getTime() + days * DAY);
    expect((await sweep(s, at(29.9))).removed).toEqual([]);
    expect((await sweep(s, at(30.1))).removed.map((f) => f.path)).toEqual([fileOf(p)]);
    expect(inDir(s, 'logo')).toEqual([]);
    expect((await sweep(s, at(31))).lines[0]).toBe('Nothing to remove.');
  });

  it('never answered: still "pending" in the queue, and counted from when its buttons stopped', async () => {
    const s = await setup();
    const p = await logo(s, 1);
    expect((await list(s, later(s, 0.5)))[0]?.removeFrom).toBeUndefined();
    expect((await sweep(s, later(s, 30.5))).removed).toEqual([]);
    expect((await sweep(s, later(s, 31.1))).removed).toHaveLength(1);
    expect((await s.intake.get(p._id))?.state).toBe('pending');
  });

  it('a receipt is kept, whatever became of its proposal and however long ago', async () => {
    const s = await setup();
    await send(s, 1, PDF, undefined, true);
    expect((await s.all())[0]?.state).toBe('cancelled');
    const [f] = await list(s, later(s, 3650));
    expect(f?.removeFrom).toBeUndefined();
    expect(f?.why).toContain('receipts are never removed');
    expect((await sweep(s, later(s, 3650))).removed).toEqual([]);
    expect(inDir(s, 'receipt')).toHaveLength(1);
  });

  it('one no proposal names is counted from the file itself', async () => {
    const s = await setup();
    stageFile('logo', JPEG, 'jpg', { root: s.root });
    const now = Date.now();
    expect((await sweep(s, new Date(now + 29 * DAY))).removed).toEqual([]);
    expect((await sweep(s, new Date(now + 31 * DAY))).removed).toHaveLength(1);
  });
});

describe('what was staged before files were moved', () => {
  /** As Save used to leave it: written, the copy on the organisation, the staged file still there and still named. */
  const legacy = async (s: Harness, id: number, caption: string) => {
    const p = await logo(s, id, caption);
    const staged = join(s.root, STAGING.logo.dir, `legacy${String(id)}.png`);
    writeFileSync(staged, readFileSync(join(s.root, fileOf(p))));
    const path = `${STAGING.logo.dir}/legacy${String(id)}.png`;
    await s.proposals.updateById(
      p._id,
      { payload: { ...(p.payload as LogoPayload), file: path } },
      p.version,
    );
    return path;
  };

  it('written, and the record has the same bytes: removed now', async () => {
    const s = await setup();
    const path = await legacy(s, 1, `${ORG} logo for light background`);
    const r = await sweep(s, s.clock.now);
    expect(r.removed.map((f) => f.path)).toEqual([path]);
    expect(r.lines.join('\n')).toContain('is the same file');
    expect(existsSync(join(s.root, (await org(s))?.logoForLight?.path ?? ''))).toBe(true);
  });

  it('not while its correction button works, nor when the stored copy is not the same', async () => {
    const s = await setup();
    await legacy(s, 1, `${ORG} logo light`);
    expect((await sweep(s, s.clock.now)).removed).toEqual([]);
    expect((await sweep(s, later(s, 1.1))).removed).toHaveLength(1);
    const other = await setup();
    await legacy(other, 1, `${ORG} logo for light background`);
    writeFileSync(join(other.root, (await org(other))?.logoForLight?.path ?? ''), 'other');
    expect((await sweep(other, other.clock.now)).removed).toEqual([]);
  });
});

describe('afterwards', () => {
  it('a path whose file was removed says when and why; one gone some other way says that', async () => {
    const s = await setup();
    const p = await logo(s, 1);
    await s.tap(2, p._id, { t: 'cancel' });
    expect(whyGone(fileOf(p), s.root)).toBeUndefined();
    await sweep(s, new Date('2027-02-20T07:00:00Z'));
    expect(whyGone(fileOf(p), s.root)).toContain('was removed on 2027-02-20 by the staging policy');
    expect(whyGone(`${STAGING.logo.dir}/x.png`, s.root)).toContain('did not remove it');
    expect(whyGone('private/events/elsewhere.png', s.root)).toBeUndefined();
    expect(readFileSync(join(s.root, REMOVED_LOG), 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('Save on one whose file is gone says so, and saves nothing', async () => {
    const s = await setup();
    const p = await logo(s, 1);
    await sweep(s, later(s, 40)); // a clock that jumped: the proposal itself is still within its day
    await s.tap(2, p._id, { t: 'save', background: 'light' });
    expect((await org(s))?.logoForLight).toBeUndefined();
    expect((await s.intake.get(p._id))?.history.at(-1)?.what).toContain('by the staging policy');
  });

  it('the listing names each file, its size, why it is there and until when', async () => {
    const s = await setup();
    const p = await logo(s, 1);
    await s.tap(2, p._id, { t: 'cancel' });
    await send(s, 3, PDF, undefined, true);
    const now = s.clock.now;
    const text = renderStaged(await list(s, now), now).join('\n');
    expect(text).toContain('Staged files, sent and not on the record (2, ');
    expect(text).toMatch(/logo .*_incoming\/.*its proposal was cancelled.*removed after \d{4}-/);
    expect(text).toMatch(/receipt .*_inbox\/.*never removed; kept/);
  });
});

it('a HEIC goes to the record as shot, beside its JPEG, and not left behind', async () => {
  const { storePhoto } = await import('../../src/events/material.js');
  const s = await setup();
  const from = stageFile('photo', HEIC, 'heic', { root: s.root });
  const r = storePhoto(s.feb._id, 'event', join(s.root, from), {
    root: s.root,
    convertHeic: (_src, dest) => {
      writeFileSync(dest, JPEG);
    },
  });
  expect(inDir(s, 'photo')).toEqual([]);
  expect(readFileSync(join(s.root, r.original ?? '')).equals(HEIC)).toBe(true);
  r.putBack();
  expect(inDir(s, 'photo')).toHaveLength(1);
});
