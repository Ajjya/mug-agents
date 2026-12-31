import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DeckPlan } from '../../src/deck/deck-plan.js';
import { deckNow, eventSlides, matchSlides, sourceOfImage } from '../../src/deck/deck-slides.js';
import { DeckError, type DrawnPage, type SlideReport } from '../../src/deck/deck-tool.js';
import { DeckService } from '../../src/deck/deck.service.js';
import type { RecordContext } from '../../src/events/record-view.js';
import { ANA, deckContext, speakerOn, talkOf } from '../support/deck-fixtures.js';

/** The slide images of an event, drawn from the deck as it is when they are asked for. A "deck" here is its slides' words. */

type Fake = string[][];
const WORDS: Record<string, string[]> = {
  intro: ['welcome', 'lisbon'],
  opening: ['sample', 'meetup', 'lisbon', 'hosted'],
  'talk-1': ['change', 'streams', 'ana', 'march', 'lisbon'],
  closing: ['community', 'lisbon'],
};
const complete = deckContext({});
const noTime = deckContext({ endTime: undefined });
const FOLDER = '20270302 MUG - Cogwheel Works';

let root: string;
let drive: string;
let config: ConstructorParameters<typeof DeckService>[0];
let drew: number;
let proven: boolean;
const tool = {
  fonts: () => Promise.resolve([]),
  prove: () => Promise.resolve([{ font: 'F', text: 'T', computed: 1, rendered: 1, ok: proven }]),
  check: () => Promise.resolve([]),
  build: (plan: DeckPlan, out: string): Promise<SlideReport[]> => {
    const keys = ['intro', 'opening', 'talk-1', 'closing'];
    writeFileSync(out, JSON.stringify([...keys.map((k) => WORDS[k]), plan.opening]));
    return Promise.resolve(
      keys.map((key) => ({ key, built: true, problems: [], words: WORDS[key] ?? [] })),
    );
  },
  render: (deck: string, out: string): Promise<DrawnPage[]> => {
    drew++;
    const pages = (JSON.parse(readFileSync(deck, 'utf8')) as unknown[]).filter((p) =>
      Array.isArray(p),
    ) as Fake;
    return Promise.resolve(
      pages.map((words, i) => {
        const file = `0${String(i + 1)}.png`;
        writeFileSync(join(out, file), words.join(' '));
        return { file, words };
      }),
    );
  },
  path: () => join(root, 'soffice'),
};
const service = () => new DeckService(config, root, tool);
const slides = (ctx: RecordContext = complete) => eventSlides(ctx, config, root, tool, service());
const deckFile = () => join(drive, FOLDER, 'deck.pptx');
const edit = (pages: Fake) => {
  writeFileSync(deckFile(), JSON.stringify(pages));
};
const W = (k: string): string[] => WORDS[k] ?? [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'slides-repo-')));
  drive = realpathSync(mkdtempSync(join(tmpdir(), 'slides-drive-')));
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, '.gitignore'), '/private/\n');
  writeFileSync(join(root, 'soffice'), '');
  drew = 0;
  proven = true;
  config = {
    DECK_KIT: 'k',
    DECK_KIT_SHA256: 'x',
    DECK_PYTHON: 'p',
    DECK_SOFFICE: 's',
    DECK_OUTPUT_DIR: drive,
  };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(drive, { recursive: true, force: true });
});

describe('the slides of an event: drawn when asked for, from the deck as it is', () => {
  it('named in order, the unfinished ones marked, with the deck they are from; nothing is put beside the deck', async () => {
    await service().build(noTime);
    expect(drew).toBe(0);
    const r = await slides();
    expect(r.images.map((i) => [i.name, i.ready])).toEqual([
      ['01-intro.png', true],
      ['02-opening-NOT-READY.png', false],
      ['03-talk-1-ana-ferreira-NOT-READY.png', false],
      ['04-closing.png', true],
    ]);
    expect(r.problem).toBeNull();
    expect(r.deck).toEqual({ ...deckNow(complete, drive, root), by: 'build' });
    for (const i of r.images) expect(existsSync(i.path)).toBe(true);
    expect(readdirSync(join(drive, FOLDER))).toEqual(['deck.pptx']);
  });

  it('the same deck is drawn once, also for two who ask together', async () => {
    await service().build(complete);
    const [a, b] = await Promise.all([slides(), slides()]);
    expect(a).toEqual(b);
    expect(await slides()).toEqual(a);
    expect(drew).toBe(1);
  });

  it('a slide edited after the build: the next picture shows the edit, and says whose the deck is', async () => {
    await service().build(complete);
    const before = await slides();
    edit([W('intro'), [...W('opening'), 'free', 'pizza'], W('talk-1'), W('closing')]);
    const after = await slides();
    const opening = (r: typeof after) =>
      readFileSync(r.images.find((i) => i.name === '02-opening.png')?.path ?? '', 'utf8');
    expect(opening(before)).not.toContain('pizza');
    expect(opening(after)).toContain('pizza');
    expect([before.deck?.by, after.deck?.by]).toEqual(['build', 'hand']);
    expect(after.deck?.sha256).not.toBe(before.deck?.sha256);
  });

  it('slides moved, added and taken out by hand keep their own names; a slide that lacked something still does', async () => {
    await service().build(noTime);
    edit([W('talk-1'), ['a', 'slide', 'of', 'mine'], W('intro'), W('opening')]);
    expect((await slides()).images.map((i) => i.name)).toEqual([
      '01-talk-1-ana-ferreira-NOT-READY.png',
      '02-your-slide.png',
      '03-intro.png',
      '04-opening-NOT-READY.png',
    ]);
    // The unfinished opening was rewritten: which one it is now cannot be told, so the unknown one is not called ready.
    edit([W('intro'), ['all', 'new', 'words'], W('talk-1')]);
    expect((await slides()).images[1]).toMatchObject({
      name: '02-your-slide-NOT-READY.png',
      ready: false,
    });
  });

  it('a speaker who is not confirmed any more: their slide is not ready at once, with no new build or drawing', async () => {
    await service().build(complete);
    expect((await slides()).images.every((i) => i.ready)).toBe(true);
    const talk = async (ctx: RecordContext) => (await slides(ctx)).images[2];
    const declined = deckContext({}, [speakerOn(ANA, 'Ana Ferreira', 'declined')]);
    for (const ctx of [deckContext({ speakers: [], runOfShow: [] }), declined])
      expect(await talk(ctx)).toMatchObject({
        name: '03-talk-1-ana-ferreira.png',
        ready: false,
        why: expect.stringContaining('not confirmed for this event now') as string,
      });
    expect((await slides(declined)).images.filter((i) => i.ready)).toHaveLength(3);
    expect(drew).toBe(1);
    // Rewritten by hand past recognition, it may still be theirs.
    edit([W('intro'), W('opening'), ['all', 'new', 'words'], W('closing')]);
    expect(await talk(complete)).toMatchObject({ name: '03-your-slide.png', ready: true });
    expect(await talk(declined)).toMatchObject({ name: '03-your-slide.png', ready: false });
  });

  describe('what is printed on a slide, against the record as it is now', () => {
    const ready = async (ctx: RecordContext) => (await slides(ctx)).images.map((i) => i.ready);
    const why = async (ctx: RecordContext, at: number) => (await slides(ctx)).images[at]?.why;
    const later = deckContext({ startTime: '19:00' });
    const TIME = ['07', '00', 'pm', '08', '30', 'pm'];
    const OLD = ['06', '30', 'pm', '08', '30', 'pm'];

    it('a time is on the opening and every talk; both stop being ready at once, and say what changed', async () => {
      await service().build(complete);
      expect(await ready(later)).toEqual([true, false, false, true]);
      expect(await why(later, 1)).toBe(
        `the record has changed since it was built: time (06:30 PM - 08:30 PM -> 07:00 PM - 08:30 PM). Build the deck again: npm run deck -- build ${complete.event._id}`,
      );
      expect(await ready(complete)).toEqual([true, true, true, true]); // changed back
      expect(drew).toBe(1);
      // For the handover: what the record says of the slide, and nothing for the ones that print none of it.
      const shows = (await slides()).images.map((i) => i.shows);
      expect(shows.map((x) => x?.key)).toEqual([undefined, 'opening', 'talk-1', undefined]);
      expect(shows[1]?.facts).toContainEqual({ label: 'time', value: '06:30 PM - 08:30 PM' });
      await service().build(later);
      expect(await ready(later)).toEqual([true, true, true, true]);
    });

    it.each<[string, RecordContext, boolean[]]>([
      ['talk title', deckContext({ speakers: [talkOf(ANA, { title: 'Other' })] }), [true, false]],
      [
        'role',
        deckContext({ speakers: [talkOf(ANA, { affiliation: 'CTO at X' })] }),
        [true, false],
      ],
      [
        'another file',
        deckContext({
          speakers: [
            talkOf(ANA, {
              photo: { path: 'private/q.jpg', addedAt: '2026-12-02T00:00:00.000Z', source: 's' },
            }),
          ],
        }),
        [true, false],
      ],
      [
        'speaker (Ana Ferreira -> Ana F.)',
        deckContext({}, [speakerOn(ANA, 'Ana F.')]),
        [true, false],
      ],
      ['event title', deckContext({ title: 'Renamed' }), [false, true]],
      [
        'venue address',
        { ...complete, venue: complete.venue && { ...complete.venue, address: 'Rua 2' } },
        [false, true],
      ],
      ['date', deckContext({ date: '2027-03-02T18:30:00.000Z', notes: 'x' }), [true, true]],
    ])('%s: only the slide it is on', async (label, ctx, expected) => {
      await service().build(complete);
      expect((await ready(ctx)).slice(1, 3)).toEqual(expected);
      if (expected.includes(false))
        expect(await why(ctx, expected.indexOf(false) + 1)).toContain(label);
    });

    it('a deck edited by hand: the words on the slide say if the new time was put there too', async () => {
      await service().build(complete);
      const page = (k: string, time: string[]) => [...W(k), ...time];
      edit([W('intro'), page('opening', TIME), page('talk-1', OLD), W('closing')]);
      expect(await ready(later)).toEqual([true, true, false, true]);
      expect(await why(later, 2)).toMatch(/the slide does not show it: time .*handover --image/);
      // A picture cannot be read off the slide.
      const photo = { path: 'private/q.jpg', addedAt: '2026-12-02T00:00:00.000Z', source: 's' };
      expect(await ready(deckContext({ speakers: [talkOf(ANA, { photo })] }))).toEqual([
        true,
        true,
        false,
        true,
      ]);
      // With nothing changed on the record, what was written by hand is hers.
      expect(await ready(complete)).toEqual([true, true, true, true]);
    });

    it('one value inside the other is told apart, both ways; a slide of her own with the old time is not ready', async () => {
      const at = (address: string): RecordContext => ({
        ...complete,
        venue: complete.venue && { ...complete.venue, address },
      });
      const [short, long] = [at('Rua 1'), at('Rua 1, Lisboa')];
      const shown = async (built: RecordContext, now: RecordContext, words: string[]) => {
        await service().build(built, { overwrite: true });
        edit([W('intro'), [...W('opening'), ...words], W('talk-1'), W('closing')]);
        return (await ready(now))[1];
      };
      expect(await shown(short, long, ['rua', '1', 'lisboa'])).toBe(true);
      expect(await shown(short, long, ['rua', '1'])).toBe(false);
      expect(await shown(long, short, ['rua', '1'])).toBe(true);
      expect(await shown(long, short, ['rua', '1', 'lisboa'])).toBe(false);

      await service().build(complete, { overwrite: true });
      edit([W('intro'), W('opening'), W('talk-1'), W('closing'), ['save', 'the', 'date', ...OLD]]);
      const mine = async (ctx: RecordContext) => (await slides(ctx)).images[4];
      expect(await mine(complete)).toMatchObject({ name: '05-your-slide.png', ready: true });
      expect(await mine(later)).toMatchObject({ ready: false });
    });
  });

  it('two talks are told apart by what is theirs, not by the date they share', () => {
    const slide = (name: string, words: string[]) => ({
      name,
      ready: true,
      words,
      speakerIds: [],
      key: name,
      facts: [],
    });
    const shared = ['tuesday', 'march', '2027', '06', '30', 'user', 'group', 'lisbon'];
    const one = slide('talk-1-ana', [...shared, 'indexes', 'ana']);
    const two = slide('talk-2-bea', [...shared, 'queues', 'bea']);
    const drawn = [two.words, one.words].map((words, i) => ({ file: String(i), words }));
    expect(matchSlides([one, two], drawn)).toEqual([two, one]);
  });

  it('keeps the images of the last two decks only', async () => {
    await service().build(complete);
    for (const word of ['one', 'two', 'three']) {
      edit([W('intro'), [word]]);
      await slides();
    }
    expect(readdirSync(join(root, 'private', 'deck', 'slides', complete.event._id))).toHaveLength(
      2,
    );
  });
});

describe('no images: a sentence that says what to do', () => {
  const why = async (ctx?: RecordContext) => {
    const r = await slides(ctx);
    expect(r).toMatchObject({ images: [], deck: null });
    return r.problem;
  };
  it('no date, no deck, two folders, no assets folder', async () => {
    expect(await why(deckContext({ date: undefined }))).toMatch(/no date/);
    expect(await why()).toBe(
      `No slides: this event has no deck. To make it: npm run deck -- build ${complete.event._id}`,
    );
    await service().build(complete);
    mkdirSync(join(drive, '20270302 MUG - copy'));
    expect(await why()).toMatch(/two or more folders/);
    config = { ...config, DECK_OUTPUT_DIR: join(drive, 'gone') };
    expect(await why()).toMatch(/not there/);
    expect(drew).toBe(0);
  });

  it('a deck of an event that is over is drawn like any other', async () => {
    const past = deckContext({ date: '2026-11-04T18:00:00.000Z' });
    await service().build(past);
    expect((await slides(past)).images).toHaveLength(4);
  });

  it('LibreOffice does not draw the fonts, or fails: said, and nothing is left to be taken for an image', async () => {
    await service().build(complete);
    proven = false;
    expect(await why()).toMatch(/does not draw the kit's fonts/);
    proven = true;
    const { render } = tool;
    tool.render = () => Promise.reject(new DeckError('LibreOffice made no PDF'));
    try {
      expect(await why()).toBe('LibreOffice made no PDF');
    } finally {
      tool.render = render;
    }
    expect(readdirSync(join(root, 'private', 'deck', 'slides', complete.event._id))).toEqual([]);
    expect((await slides()).images).toHaveLength(4);
  });

  it('a deck half written by a build is not taken for an edit, nor one from before slides were recorded for ready', async () => {
    await service().build(complete);
    const file = join(root, 'private', 'deck', 'state', `${complete.event._id}.json`);
    const change = (f: (x: { writing?: object; slides?: object }) => void) => {
      const s = JSON.parse(readFileSync(file, 'utf8')) as { folders: Record<string, object> };
      Object.values(s.folders).forEach(f);
      writeFileSync(file, JSON.stringify(s));
    };
    change((x) => (x.slides = [{ name: 'intro', ready: true, words: [], speakerIds: [] }]));
    expect(await why()).toMatch(/built before its slides were recorded/);
    change((x) => delete x.slides);
    expect(await why()).toMatch(/built before its slides were recorded.*npm run deck -- build/);
    await service().build(complete);
    change((x) => (x.writing = { 'deck.pptx': 'f'.repeat(64) }));
    writeFileSync(deckFile(), 'half');
    expect(await why()).toMatch(/being built/);
  });

  it('a link out of the assets folder, or a folder macOS keeps from it', async () => {
    await service().build(complete);
    const outside = join(root, 'elsewhere.pptx');
    copyFileSync(deckFile(), outside);
    rmSync(deckFile());
    symlinkSync(outside, deckFile());
    expect(await why()).toMatch(/leads outside/);
    chmodSync(drive, 0o000);
    try {
      expect(await why()).toMatch(/cannot be read/);
      expect(deckNow(complete, drive, root)).toBeUndefined();
    } finally {
      chmodSync(drive, 0o700);
    }
  });
});

describe('which deck an image is from', () => {
  it('known for an image made here, by its path; not for a copy, a picture changed since, or another file', async () => {
    await service().build(complete);
    const r = await slides();
    const path = r.images[1]?.path ?? '';
    expect(sourceOfImage(path, root)).toEqual({
      slide: '02-opening.png',
      deckSha256: r.deck?.sha256,
      deckModifiedAt: r.deck?.modifiedAt,
      deckBy: 'build',
    });
    const copy = join(root, '02-opening.png');
    copyFileSync(path, copy);
    expect(sourceOfImage(copy, root)).toBeUndefined();
    writeFileSync(path, 'retouched');
    expect(sourceOfImage(path, root)).toBeUndefined();
  });

  it('the deck now: another checksum once it is saved again, null once it is gone, unknown with no drive', async () => {
    await service().build(complete);
    const before = deckNow(complete, drive, root);
    edit([['x']]);
    utimesSync(deckFile(), new Date('2027-01-10T09:02:00Z'), new Date('2027-01-10T09:02:00Z'));
    const after = deckNow(complete, drive, root);
    expect(after?.modifiedAt).toBe('2027-01-10T09:02:00.000Z');
    expect(after?.sha256).not.toBe(before?.sha256);
    rmSync(deckFile());
    expect(deckNow(complete, drive, root)).toBeNull();
    expect(deckNow(complete, join(drive, 'gone'), root)).toBeUndefined();
  });
});
