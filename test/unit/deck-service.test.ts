import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { DeckPlan } from '../../src/deck/deck-plan.js';
import type { ProofLine, SlideReport } from '../../src/deck/deck-tool.js';
import type { RecordContext } from '../../src/events/record-view.js';
import { deckDay } from '../../src/deck/deck-daily.js';
import { DeckError } from '../../src/deck/deck-tool.js';
import {
  DeckService,
  HandEditedError,
  readState,
  TwoFoldersError,
} from '../../src/deck/deck.service.js';
import { ANA, BEA, deckContext, HOST, segment, talkOf } from '../support/deck-fixtures.js';

/** The files the generator owns, with a tool that writes the plan as the "deck": what is tested is who overwrites what. */
class FakeTool {
  proven = true;
  fonts = () => Promise.resolve([]);
  prove = (): Promise<ProofLine[]> =>
    Promise.resolve([{ font: 'F', text: 'T', computed: 1, rendered: 1, ok: this.proven }]);
  report = (plan: DeckPlan): SlideReport[] =>
    ['intro', 'opening', ...plan.slides.filter((s) => s.talk).map((s) => s.key), 'closing'].map(
      (key) => ({ key, built: true, problems: [] }),
    );
  check = (plan: DeckPlan) => Promise.resolve(this.report(plan));
  build = (plan: DeckPlan, out: string) => {
    writeFileSync(out, JSON.stringify(plan));
    return Promise.resolve(this.report(plan));
  };
  path = () => join(root, 'soffice');
}

let root: string;
let drive: string;
let tool: FakeTool;
let service: DeckService;
const FOLDER = '20270302 MUG - Cogwheel Works';
const complete = deckContext({});
const noTime = deckContext({ endTime: undefined });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'deck-repo-')));
  drive = realpathSync(mkdtempSync(join(tmpdir(), 'deck-drive-')));
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, '.gitignore'), '/private/\n');
  writeFileSync(join(root, 'soffice'), '');
  mkdirSync(join(root, 'tools', 'deck'), { recursive: true });
  writeFileSync(join(root, 'tools', 'deck', 'deck.py'), '');
  tool = new FakeTool();
  service = new DeckService(
    {
      DECK_KIT: 'k',
      DECK_KIT_SHA256: 'x',
      DECK_PYTHON: 'p',
      DECK_SOFFICE: 's',
      DECK_OUTPUT_DIR: drive,
    },
    root,
    tool,
  );
});
const at = (...p: string[]): string => join(drive, FOLDER, ...p);
type State = ReturnType<typeof readState>;
const stateFile = () => join(root, 'private', 'deck', 'state', `${complete.event._id}.json`);
const built = () => {
  const [folder] = Object.values(readState(root, complete.event._id).folders);
  if (!folder) throw new Error('nothing was built');
  return folder;
};

describe('M12: the event folder', () => {
  it('holds the deck and nothing else: a build draws no image, and does not ask LibreOffice for anything', async () => {
    tool.prove = () => Promise.reject(new Error('asked LibreOffice'));
    const r = await service.build(complete);
    expect(readdirSync(at())).toEqual(['deck.pptx']);
    expect(r.changed).toBe(true);
    expect(Object.keys(r.written)).toEqual(['deck.pptx']);
    expect(built().slides?.map((s) => [s.name, s.ready])).toEqual([
      ['intro', true],
      ['opening', true],
      ['talk-1-ana-ferreira', true],
      ['closing', true],
    ]);
  });

  it('two runs of one record write the same thing once', async () => {
    await service.build(complete);
    const before = readFileSync(at('deck.pptx'));
    const r = await service.build(complete);
    expect(r.changed).toBe(false);
    expect(readFileSync(at('deck.pptx')).equals(before)).toBe(true);
  });

  it('a late time: the next run picks it up, and the slides that lacked it are ready', async () => {
    const lacking = () => built().slides?.filter((s) => !s.ready).length;
    await service.build(noTime);
    expect(lacking()).toBe(2);
    expect((await service.build(complete)).changed).toBe(true);
    expect(lacking()).toBe(0);
  });

  it('never touches a file of yours: receipts, expenses, a picture in slides', async () => {
    await service.build(complete);
    mkdirSync(at('slides'));
    const mine = [at('receipts.pdf'), at('expenses.xlsx'), at('slides', 'mine.png')];
    for (const p of mine) writeFileSync(p, 'mine');
    await service.build(noTime);
    for (const p of mine) expect(readFileSync(p, 'utf8')).toBe('mine');
  });

  it('the images an older build left go, as they are of an older deck; one changed since stays and is said', async () => {
    await service.build(noTime);
    mkdirSync(at('slides'));
    writeFileSync(at('slides', '01-intro.png'), 'old');
    writeFileSync(at('slides', '02-opening.png'), 'old');
    const s = JSON.parse(readFileSync(stateFile(), 'utf8')) as State;
    for (const f of Object.values(s.folders))
      for (const n of ['01-intro.png', '02-opening.png'])
        f.files[`slides/${n}`] = createHash('sha256').update('old').digest('hex');
    writeFileSync(stateFile(), JSON.stringify(s));
    writeFileSync(at('slides', '02-opening.png'), 'mine now');
    const r = await service.build(complete);
    expect(readdirSync(at('slides'))).toEqual(['02-opening.png']);
    expect(r.notes.join()).toContain('02-opening.png is not as it was made');
    expect((await service.build(complete)).notes).toEqual([]);
  });
});

describe('M12: the folder is found by its day, never by its name', () => {
  const joint = { ...complete, coHosts: [HOST] };
  it('a co-host lands: the same folder is renamed, with everything in it', async () => {
    await service.build(complete);
    writeFileSync(at('receipts.pdf'), 'mine');
    const r = await service.build(joint);
    expect(readdirSync(drive)).toEqual(['20270302 MUG - Sprocket User Group - Cogwheel Works']);
    expect(readFileSync(join(r.folder, 'receipts.pdf'), 'utf8')).toBe('mine');
    expect(r.notes.join()).toContain('Renamed');
    expect((await service.build(joint)).changed).toBe(false);
  });
  it('renamed by hand: found, used, and its name left alone', async () => {
    await service.build(complete);
    renameSync(at(), join(drive, '20270302 MUG - my name'));
    const r = await service.build(joint);
    expect(readdirSync(drive)).toEqual(['20270302 MUG - my name']);
    expect(r.deck).toBe(join(drive, '20270302 MUG - my name', 'deck.pptx'));
  });
  it('made by hand before the first deck: used, not renamed', async () => {
    mkdirSync(join(drive, '20270302 MUG - by hand'));
    await service.build(complete);
    expect(readdirSync(drive)).toEqual(['20270302 MUG - by hand']);
  });
  it('two with the same day: stops, names both, writes nothing', async () => {
    mkdirSync(at());
    mkdirSync(join(drive, '20270302 MUG - other'));
    await expect(service.build(complete)).rejects.toThrow(TwoFoldersError);
    expect(readdirSync(at())).toEqual([]);
  });
  it('a file, or a longer number, is not the folder', async () => {
    writeFileSync(join(drive, '20270302 notes.txt'), '');
    mkdirSync(join(drive, '202703021 other'));
    await service.build(complete);
    expect(existsSync(at('deck.pptx'))).toBe(true);
  });
});

describe('M12: the daily run', () => {
  const memory = () => {
    const m = new Map<string, string>();
    return { get: (k: string) => m.get(k), set: (k: string, v: string) => void m.set(k, v) };
  };
  const now = new Date('2027-01-10T12:00:00Z');
  const { photo: _photo, ...bare } = talkOf(ANA);
  const noPhoto = deckContext({ speakers: [bare] });

  it('rebuilds upcoming decks only', async () => {
    const past = deckContext({ date: '2026-11-04T18:00:00.000Z' });
    const d = await deckDay([past, complete], service, memory(), now);
    expect(readdirSync(drive)).toEqual([FOLDER]);
    expect(d.lines[0]).toContain('rebuilt');
    expect((await deckDay([complete], service, memory(), now)).lines[0]).toContain('unchanged');
  });

  it('a missing photo is reported once, and again only when that slide changes', async () => {
    const m = memory();
    const says = async (c: RecordContext) =>
      (await deckDay([c], service, m, now)).lines.join('\n').includes('photo');
    expect(await says(noPhoto)).toBe(true);
    expect(await says(noPhoto)).toBe(false);
    // A time going missing is no news about the photo; a new title is.
    expect(await says(deckContext({ speakers: [bare], endTime: undefined }))).toBe(false);
    expect(await says(deckContext({ speakers: [{ ...bare, title: 'Another title' }] }))).toBe(true);
    // It came, and went again.
    expect(await says(complete)).toBe(false);
    expect(await says(noPhoto)).toBe(true);
  });

  it('two on one talk: each photo is asked for once, and one arriving does not ask for the other again', async () => {
    const m = memory();
    const { photo, ...rest } = talkOf(ANA);
    const co = { ...rest, speakerId: BEA };
    const says = async (ana: object) =>
      (
        await deckDay(
          [
            deckContext({
              speakers: [{ ...rest, ...ana }, co],
              runOfShow: [{ ...segment(ANA), coSpeakerIds: [BEA] }],
            }),
          ],
          service,
          m,
          now,
        )
      ).lines.join('\n');
    const first = await says({});
    expect(first).toContain('Ana Ferreira: photo');
    expect(first).toContain('Bea Two: photo');
    expect(await says({ photo })).not.toContain('photo');
  });

  it('a slide that lacks only its photo is never called ready while quiet; other blocks still show', async () => {
    const m = memory();
    await deckDay([noPhoto], service, m, now);
    const quiet = (await deckDay([noPhoto], service, m, now)).lines.join('\n');
    expect(quiet).not.toContain('Talk 1');
    const more = deckContext({ speakers: [bare], endTime: undefined });
    const lines = (await deckDay([more], service, m, now)).lines.join('\n');
    expect(lines).toMatch(/Talk 1.*NOT ready/);
  });

  it('a hand edit is asked about once, not every morning; other failures are failures', async () => {
    const m = memory();
    await deckDay([complete], service, m, now);
    writeFileSync(at('deck.pptx'), 'edited');
    expect((await deckDay([complete], service, m, now)).asks).toBe(1);
    const again = await deckDay([complete], service, m, now);
    expect(again).toMatchObject({ asks: 0, failed: [] });
    expect(again.lines[0]).toContain('NOT rebuilt');
    tool.build = () => Promise.reject(new DeckError('kit CHANGED'));
    writeFileSync(at('deck.pptx'), '');
    const other = { ...complete, event: { ...complete.event, date: '2027-04-06T18:00:00.000Z' } };
    expect((await deckDay([other], service, m, now)).failed).toHaveLength(1);
  });
});

describe('M12: an edit by hand is never written over', () => {
  it('edited: stops, writing nothing, and what is known of its slides stays', async () => {
    await service.build(complete);
    const before = built();
    writeFileSync(at('deck.pptx'), 'edited');
    await expect(service.build(noTime)).rejects.toThrow(HandEditedError);
    expect(readFileSync(at('deck.pptx'), 'utf8')).toBe('edited');
    expect(built()).toEqual(before);
  });

  it('a deck it never wrote stops it too', async () => {
    mkdirSync(at(), { recursive: true });
    writeFileSync(at('deck.pptx'), 'somebody else');
    await expect(service.build(complete)).rejects.toThrow(HandEditedError);
  });

  it('an edit made WHILE it builds counts', async () => {
    await service.build(complete);
    const build = tool.build;
    tool.build = (plan, out) => {
      writeFileSync(at('deck.pptx'), 'edited meanwhile');
      return build(plan, out);
    };
    await expect(service.build(noTime)).rejects.toThrow(HandEditedError);
    expect(readFileSync(at('deck.pptx'), 'utf8')).toBe('edited meanwhile');
  });

  it('--overwrite rebuilds and keeps a copy; a deleted deck is simply made again', async () => {
    await service.build(complete);
    writeFileSync(at('deck.pptx'), 'edited');
    const r = await service.build(complete, { overwrite: true });
    expect(r.kept.map((k) => readFileSync(k, 'utf8'))).toEqual(['edited']);
    expect((await service.build(complete)).changed).toBe(false);
  });
});

describe('M12: a cloud drive is watching the folder', () => {
  const memory = { get: () => undefined, set: () => undefined };
  const now = new Date('2027-01-10T12:00:00Z');

  it('a file that is there stays the same file with other contents, a shorter one too', async () => {
    await service.build(noTime);
    const inode = statSync(at('deck.pptx')).ino;
    const long = statSync(at('deck.pptx')).size;
    const r = await service.build(complete);
    expect(r.changed).toBe(true);
    expect(statSync(at('deck.pptx')).size).toBeLessThan(long);
    expect(statSync(at('deck.pptx')).ino).toBe(inode);
    expect(service.readBack(r)).toEqual([]);
    expect(readdirSync(at())).toEqual(['deck.pptx']); // nothing put aside
  });

  it('a run stopped halfway is taken up again: not a hand edit, and a copy is kept', async () => {
    await service.build(complete);
    const s = JSON.parse(readFileSync(stateFile(), 'utf8')) as {
      folders: Record<string, { files: Record<string, string>; writing?: object }>;
    };
    for (const f of Object.values(s.folders)) {
      expect(f.writing).toBeUndefined();
      f.writing = { ...f.files };
    }
    writeFileSync(stateFile(), JSON.stringify(s));
    writeFileSync(at('deck.pptx'), 'half');
    const r = await service.build(complete);
    expect(r.kept.map((k) => readFileSync(k, 'utf8'))).toEqual(['half']);
    expect(service.readBack(r)).toEqual([]);
    writeFileSync(at('deck.pptx'), 'edited');
    await expect(service.build(complete)).rejects.toThrow(HandEditedError);
  });

  it('files that go right after the run wrote them: blocked in the report, and the run fails', async () => {
    const d = await deckDay([complete], service, memory, now, () => {
      rmSync(at('deck.pptx'));
      return Promise.resolve();
    });
    const text = d.lines.join('\n');
    expect(text).toContain(
      'the deck is blocked on a file that is not there after the run wrote it',
    );
    expect(text).toContain(`  - ${at('deck.pptx')}: it was written, and is not there`);
    expect(d.failed).toHaveLength(1);
  });

  it('files that go later: the next run says so, and has made them again', async () => {
    expect((await deckDay([complete], service, memory, now)).lines.join()).not.toContain(
      'any more',
    );
    rmSync(at('deck.pptx'));
    const d = await deckDay([complete], service, memory, now);
    expect(d.lines.join('\n')).toContain(`  - ${at('deck.pptx')}: it was not there any more`);
    expect(d.failed).toEqual([]);
    expect(existsSync(at('deck.pptx'))).toBe(true);
  });
});

describe('M12: where it writes', () => {
  it('a missing assets root is refused, never created', async () => {
    const gone = join(drive, 'not-mounted');
    await expect(service.build(complete, { out: gone })).rejects.toThrow(/does not exist/);
    expect(existsSync(gone)).toBe(false);
  });
  it('an event folder that is a link out of the assets root is refused', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'deck-outside-'));
    symlinkSync(outside, at());
    await expect(service.build(complete)).rejects.toThrow(/leads outside/);
    expect(readdirSync(outside)).toEqual([]);
  });
  it('a tracked place in the repository is refused', async () => {
    mkdirSync(join(root, 'public'));
    await expect(service.build(complete, { out: join(root, 'public') })).rejects.toThrow(
      /Refusing/,
    );
  });
  it('a cancelled event and one with no date have no deck', async () => {
    await expect(service.build(deckContext({ phase: 'cancelled' }))).rejects.toThrow(/cancelled/);
    await expect(service.build(deckContext({ date: undefined }))).rejects.toThrow(/no date/);
  });
});
