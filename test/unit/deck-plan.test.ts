import { describe, expect, it } from 'vitest';
import { logoFor } from '../../src/domain/organisation-logo.js';
import { deckPlan, kitDay, kitTime, roleAndCompany } from '../../src/deck/deck-plan.js';
import { folderName, folderPrefix } from '../../src/deck/deck.service.js';
import { readiness, renderReadiness } from '../../src/events/readiness.js';
import { renderBrief, type RecordContext } from '../../src/events/record-view.js';
import {
  ANA,
  BEA,
  CY,
  deckContext,
  HOST,
  segment,
  speakerOn,
  talkOf,
} from '../support/deck-fixtures.js';

const NOW = new Date('2027-01-10T12:00:00Z');
const slide = (ctx: RecordContext, key: string) => {
  const s = deckPlan(ctx).slides.find((x) => x.key === key);
  if (!s) throw new Error(`no ${key}`);
  return s;
};
const short = (ps: { short: string }[]): string[] => ps.map((p) => p.short);

describe('M12: the words of the kit', () => {
  it('writes a day and a time as the kit does', () => {
    expect(kitDay('2027-02-23')).toBe('TUESDAY, FEBRUARY 23, 2027');
    expect(['00:15', '09:05', '12:00', '18:30'].map(kitTime)).toEqual([
      '1215 AM',
      '0905 AM',
      '1200 PM',
      '0630 PM',
    ]);
  });
  it('splits an affiliation at its first "at", and leaves the company empty when there is none', () => {
    expect(roleAndCompany('Data Gardener at Sprocket & Co.')).toEqual({
      role: 'Data Gardener',
      company: 'Sprocket & Co.',
    });
    expect(roleAndCompany('Independent consultant')).toEqual({
      role: 'Independent consultant',
      company: '',
    });
  });
  it('the folder: the LOCAL day, partners, venue; what the record lacks is left out', () => {
    expect(folderPrefix('2027-07-31T23:30:00.000Z', 'Europe/Lisbon')).toBe('20270801');
    const solo = deckContext({});
    const at = (c: RecordContext) => folderName(c, '20270302');
    expect(at(solo)).toBe('20270302 MUG - Cogwheel Works');
    expect(at({ ...solo, coHosts: [HOST] })).toBe(
      '20270302 MUG - Sprocket User Group - Cogwheel Works',
    );
    expect(at({ ...solo, venue: null })).toBe('20270302 MUG');
    expect(at({ ...solo, venue: HOST, coHosts: [HOST] })).toBe(
      '20270302 MUG - Sprocket User Group',
    );
    expect(at({ ...solo, venue: { ...HOST, name: 'A/B: ../C ' } })).toBe(
      '20270302 MUG - A-B- ..-C',
    );
  });
});

describe('M12: talks are ordered by the run of show, and by nothing else', () => {
  it('the n-th speaker segment is talk n, whatever order the speakers are stored in', () => {
    const ctx = deckContext({
      speakers: [talkOf(ANA), talkOf(BEA), talkOf(CY)],
      runOfShow: [
        { kind: 'opening', runBy: { organiser: true } },
        segment(CY),
        segment(ANA),
        segment(BEA),
      ],
    });
    expect(deckPlan(ctx).slides.map((s) => [s.key, s.speakerId])).toEqual([
      ['opening', undefined],
      ['talk-1', CY],
      ['talk-2', ANA],
      ['talk-3', BEA],
    ]);
  });
  it('two talks with the same title stay two slides', () => {
    const ctx = deckContext({
      speakers: [talkOf(ANA, { title: 'Indexes' }), talkOf(BEA, { title: 'Indexes' })],
      runOfShow: [segment(ANA), segment(BEA)],
    });
    expect(deckPlan(ctx).slides.filter((s) => s.talk)).toHaveLength(2);
  });
  it('a declined speaker gives up their place; an unconfirmed one keeps it', () => {
    const ctx = deckContext(
      {
        speakers: [talkOf(ANA), talkOf(BEA), talkOf(CY)],
        runOfShow: [segment(ANA), segment(BEA), segment(CY)],
      },
      [speakerOn(ANA, 'Ana', 'declined'), speakerOn(BEA, 'Bea', 'invited'), speakerOn(CY, 'Cy')],
    );
    expect(slide(ctx, 'talk-1')).toMatchObject({ speakerId: BEA });
    expect(short(slide(ctx, 'talk-1').needs)).toEqual(['confirmation']);
    expect(slide(ctx, 'talk-2').talk).toMatchObject({ number: 2 });
  });
  it('a confirmed speaker with no segment has no slide, and is told how to get one', () => {
    const s = slide(deckContext({ speakers: [talkOf(ANA)], runOfShow: [] }), `unplaced-${ANA}`);
    expect(s.talk).toBeUndefined();
    expect(s.needs[0]?.how).toContain('talk <n>, speaker Ana');
  });
  it('a display title goes on the slide; the title stays the title', () => {
    const ctx = deckContext({
      speakers: [talkOf(ANA, { title: 'A very long title indeed', displayTitle: 'Short' })],
      runOfShow: [segment(ANA)],
    });
    expect(slide(ctx, 'talk-1').talk?.title).toBe('Short');
    expect(ctx.event.speakers?.[0]?.title).toBe('A very long title indeed');
  });
});

describe('M12: a talk several speakers give is one slide', () => {
  const shared = (
    ana: object = {},
    bea: object = {},
    statuses?: Parameters<typeof deckContext>[1],
  ) =>
    deckContext(
      {
        speakers: [talkOf(ANA, ana), talkOf(BEA, bea)],
        runOfShow: [{ ...segment(BEA), coSpeakerIds: [ANA] }],
      },
      statuses,
    );
  it('all of them on it, in the order of the run of show', () => {
    const plan = deckPlan(shared());
    expect(plan.slides.map((s) => s.key)).toEqual(['opening', 'talk-1']);
    expect(plan.slides[1]?.talk?.speakers.map((s) => s.name)).toEqual(['Bea Two', 'Ana Ferreira']);
  });
  it('the title is on any one of them; two different ones are asked about', () => {
    expect(slide(shared({ title: 'Ours' }, { title: undefined }), 'talk-1').talk?.title).toBe(
      'Ours',
    );
    const two = shared({ title: 'Mine' }, { title: 'Hers' });
    expect(short(slide(two, 'talk-1').needs)).toEqual(['one title']);
    expect(
      slide(shared({ title: 'Mine', displayTitle: 'Ours' }, { title: 'Hers' }), 'talk-1').talk
        ?.title,
    ).toBe('Ours');
  });
  it('one not confirmed holds the slide; one who declined leaves it', () => {
    const with_ = (status: 'invited' | 'declined') =>
      shared({}, {}, [speakerOn(ANA, 'Ana', status), speakerOn(BEA, 'Bea')]);
    expect(short(slide(with_('invited'), 'talk-1').needs)).toEqual(['confirmation']);
    expect(slide(with_('declined'), 'talk-1').talk?.speakers).toHaveLength(1);
  });
  it('a talk with no speaker yet is a blocked slide with its number', () => {
    const ctx = deckContext({ runOfShow: [{ kind: 'speaker' }, segment(ANA)] });
    expect(short(slide(ctx, 'talk-1').needs)).toEqual(['a speaker']);
    expect(slide(ctx, 'talk-2').talk?.number).toBe(2);
  });
  it('the brief names them together, and says nothing of a runner nobody set', () => {
    const { runBy: _r, ...bare } = segment(ANA);
    const brief = renderBrief(
      deckContext({
        speakers: [talkOf(ANA), talkOf(BEA)],
        runOfShow: [{ ...bare, coSpeakerIds: [BEA] }],
      }),
    );
    expect(brief).toContain('1. Talk: Ana Ferreira and Bea Two ("Change streams at scale")\n');
  });
});

describe('M12: what a slide lacks', () => {
  const bare = deckContext({
    listing: {},
    startTime: undefined,
    endTime: undefined,
    coHostOrganisationIds: [HOST._id],
    speakers: [],
    runOfShow: [],
  });
  it("early on: a joint opening, made with the kit's text and blocked on everything it lacks", () => {
    const joint: RecordContext = { ...bare, coHosts: [HOST], venue: { ...HOST, name: 'Works' } };
    const plan = deckPlan(joint);
    expect(plan.opening).toMatchObject({ joint: true, venue: 'Works' });
    for (const k of ['link', 'time', 'address', 'logo']) expect(plan.opening).not.toHaveProperty(k);
    const s = slide(joint, 'opening');
    expect(s.needs).toEqual([]);
    expect(short(s.standIns)).toEqual([
      'the venue address',
      "the co-host's logo",
      'the start and end time',
    ]);
    expect(short(slide(joint, 'talks').needs)).toEqual(['a confirmed speaker']);
  });
  it('no registration link blocks the talk slides, which show it, and not the opening', () => {
    const ctx = deckContext({ listing: {} });
    expect(slide(ctx, 'opening').standIns).toEqual([]);
    expect(short(slide(ctx, 'talk-1').standIns)).toEqual(['the registration link']);
  });
  it('one time without the other is not put on the slide', () => {
    const ctx = deckContext({ endTime: undefined });
    expect(deckPlan(ctx).opening).not.toHaveProperty('time');
    expect(short(slide(ctx, 'opening').standIns)).toEqual(['the end time']);
  });
  it('two co-hosts: the kit has one place, and neither is chosen', () => {
    const logo = { path: 'private/x.png', addedAt: '2027-01-01T00:00:00.000Z' };
    const two: RecordContext = {
      ...deckContext({}),
      coHosts: [
        { ...HOST, logoForLight: logo },
        { ...HOST, _id: ANA, logoForLight: logo },
      ],
    };
    expect(deckPlan(two).opening).not.toHaveProperty('logo');
    expect(short(slide(two, 'opening').standIns)).toEqual(['one co-host logo']);
  });
  it('the opening takes the logo for light backgrounds, and is blocked when only the other is stored', () => {
    const at = '2027-01-01T00:00:00.000Z';
    const light = { path: 'private/light.png', addedAt: at };
    const dark = { path: 'private/dark.png', addedAt: at };
    const both = {
      ...deckContext({}),
      coHosts: [{ ...HOST, logoForLight: light, logoForDark: dark }],
    };
    expect(deckPlan(both).opening.logo).toBe(light.path);
    expect(slide(both, 'opening').standIns).toEqual([]);
    const only = { ...deckContext({}), coHosts: [{ ...HOST, logoForDark: dark }] };
    expect(deckPlan(only).opening).not.toHaveProperty('logo');
    const [ask] = slide(only, 'opening').standIns;
    expect(ask?.short).toBe("the co-host's logo for light backgrounds");
    expect(ask?.what).toContain('only the one for dark backgrounds is stored');
    // On a dark panel the choice flips.
    expect(logoFor(only.coHosts[0] ?? HOST, 'dark')).toEqual(dark);
  });
  it("readiness has a part per slide, blocked while the kit's text shows", () => {
    const complete = readiness(deckContext({}), NOW).find((r) => r.consumer === 'Event deck');
    expect(complete).toMatchObject({ state: 'ready' });
    expect(complete?.parts?.map((p) => p.state)).toEqual(['ready', 'ready']);
    const noLink = readiness(deckContext({ listing: {} }), NOW).find(
      (r) => r.consumer === 'Event deck',
    );
    // The opening needs no link, so it is ready by itself; the talk slide still waits.
    expect(noLink?.parts?.map((p) => p.state)).toEqual(['ready', 'blocked']);
    const noTime = readiness(deckContext({ endTime: undefined }), NOW).find(
      (r) => r.consumer === 'Event deck',
    );
    expect(noTime?.state).toBe('blocked');
    expect(renderReadiness(noTime ? [noTime] : [])).toContain(
      'Event deck: blocked on the end time\n',
    );
  });
});

describe('M12: a photo is asked of a confirmed speaker', () => {
  it('and not of one who has not confirmed', () => {
    const { photo: _p, ...bare } = talkOf(ANA);
    const of = (status: 'invited' | 'confirmed') =>
      short(
        slide(deckContext({ speakers: [bare] }, [speakerOn(ANA, 'Ana', status)]), 'talk-1')
          .standIns,
      );
    expect(of('confirmed')).toContain('a photo');
    expect(of('invited')).not.toContain('a photo');
  });
});
