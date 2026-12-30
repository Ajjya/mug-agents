import { describe, expect, it } from 'vitest';
import type { NotePayload } from '../../src/domain/proposal.schema.js';
import { assignTalk, isSkipped, numberedTalks } from '../../src/events/talk-order.js';
import { talkAssignments } from '../../src/intake/note/talk-speakers.js';
import { ANA, BEA, CY, segment } from '../support/deck-fixtures.js';
import { buildIntake, msg, NULLS, seed } from '../support/intake-harness.js';

const nobody = () => false;
const numbers = (ros: Parameters<typeof numberedTalks>[0], out: (id: string) => boolean = nobody) =>
  numberedTalks(ros, out).map((t) => [t.number, t.speakerIds]);

describe('M12: talk n is the n-th speaker segment', () => {
  const ros = [
    { kind: 'opening' as const, runBy: { organiser: true as const } },
    { ...segment(ANA), coSpeakerIds: [BEA] },
    segment(CY),
    { kind: 'closing' as const, runBy: { organiser: true as const } },
  ];
  it('counts a shared talk once; it is skipped only when all of them declined', () => {
    expect(numbers(ros)).toEqual([
      [1, [ANA, BEA]],
      [2, [CY]],
    ]);
    expect(numbers(ros, (id) => id === ANA)[0]).toEqual([1, [BEA]]);
    expect(isSkipped(segment(ANA), (id) => id === ANA)).toBe(true);
    expect(numbers(ros, (id) => id !== CY)).toEqual([[1, [CY]]]);
  });
  it('a talk is made before the closing, and the ones before it are made empty', () => {
    const only = ros.filter((r) => r.kind !== 'speaker');
    const next = assignTalk(only, nobody, 2, [ANA, BEA]);
    expect(next.map((r) => r.kind)).toEqual(['opening', 'speaker', 'speaker', 'closing']);
    expect(numbers(next)).toEqual([
      [1, []],
      [2, [ANA, BEA]],
    ]);
    expect(numbers(assignTalk(next, nobody, 1, [CY]))).toEqual([
      [1, [CY]],
      [2, [ANA, BEA]],
    ]);
  });
  it('someone who moves leaves the other talk, which keeps its number, runner and notes', () => {
    const next = assignTalk(ros, nobody, 2, [ANA]);
    expect(numbers(next)).toEqual([
      [1, [BEA]],
      [2, [ANA]],
    ]);
    expect(next[2]?.runBy).toEqual({ organiser: true });
    expect(numbers(assignTalk(ros, nobody, 1, [CY]))).toEqual([
      [1, [CY]],
      [2, []],
    ]);
  });
});

describe('M12: a note gives a talk by its number', () => {
  const read = (n: string) => talkAssignments(n).map((a) => [a.talk, ...a.names]);
  it.each([
    ['talk 2, speakers Ana Ferreira and João Silva', [[2, 'Ana Ferreira', 'João Silva']]],
    [
      'Talk 1: Ana Ferreira, Bea Two e Cy da Three, all agreed',
      [[1, 'Ana Ferreira', 'Bea Two', 'Cy da Three']],
    ],
    [
      'talk 1 is Ana F. Silva. Talk 3 by Bea Two',
      [
        [1, 'Ana F. Silva'],
        [3, 'Bea Two'],
      ],
    ],
    ['talk 2 with Ana Ferreira for February', [[2, 'Ana Ferreira']]],
    [
      'talk 1, speakers Maria Sample, Monica Two and May Three',
      [[1, 'Maria Sample', 'Monica Two', 'May Three']],
    ],
    ['talk 2 on Tuesday, Ana Ferreira', []],
    ['talk 2 will be 30 minutes', []],
    ['talk 2 for February', []],
    ['the talk 20 people asked for, Ana Ferreira', []],
    ['the talk is by Ana Ferreira', []],
  ])('%s', (n, want) => {
    expect(read(n)).toEqual(want);
  });
  it('names it stopped before are said, not dropped in silence', () => {
    expect(talkAssignments('talk 2, Ana Ferreira confirmed and Bea Two')[0]?.unread).toContain(
      'Bea Two',
    );
  });
});

describe('M12: "talk 2, speakers ..." to the bot', () => {
  type Harness = Awaited<ReturnType<typeof buildIntake>>;
  const payload = async (s: Harness): Promise<NotePayload> =>
    (await s.all()).at(-1)?.payload as NotePayload;
  const shown = async (s: Harness): Promise<string> => {
    const p = (await s.all()).at(-1);
    return p ? (await s.intake.view(p)).text : '';
  };
  const send = async (s: Harness, id: number, text: string): Promise<string> => {
    await s.bot.handle(msg(id, text));
    const p = (await s.all()).at(-1)?._id ?? '';
    if ((await payload(s)).choosingEvent) await s.tap(id + 1, p, { t: 'yes', candidate: 0 });
    return p;
  };
  const write = async (s: Harness, p: string, leave: string[] = []): Promise<void> => {
    for (const [field, f] of (await payload(s)).fields.entries())
      if (!leave.includes(f.value)) await s.tap(50 + field, p, { t: 'toggle', field, to: true });
    await s.tap(70, p, { t: 'write' });
    expect((await s.all()).at(-1)?.state).toBe('written');
  };
  const talksOf = async (s: Harness) => {
    const names = new Map(
      (await s.speakers.findMany({ limit: 50 })).items.map((x) => [x._id, x.name]),
    );
    return numberedTalks((await s.admin.find(s.feb._id)).runOfShow ?? [], nobody).map((t) =>
      t.speakerIds.map((id) => names.get(id)),
    );
  };
  const NOTE = 'talk 2, speakers Ana Ferreira and João Silva';

  it("two new speakers on talk 2, in the note's order; talk 1 is kept for someone", async () => {
    const s = await buildIntake({ extraction: { ...NULLS, speaker_name: 'Ana Ferreira' } });
    await write(s, await send(s, 1, NOTE));
    expect(await talksOf(s)).toEqual([[], ['Ana Ferreira', 'João Silva']]);
    expect((await s.admin.find(s.feb._id)).speakers).toHaveLength(2);
    expect((await s.speakers.findMany({ limit: 50 })).items).toHaveLength(2);
    // The same note again has nothing to write.
    await send(s, 10, NOTE);
    expect((await payload(s)).fields).toEqual([]);
    expect((await payload(s)).notes.join()).toContain('Already on the record: talk 2');
  });

  it('what else it says about one of them is written to that one', async () => {
    const s = await buildIntake({
      extraction: { ...NULLS, speaker_name: 'Ana Ferreira', speaker_confirmed: 'confirmed' },
    });
    await write(s, await send(s, 1, 'talk 1, speaker Ana Ferreira, confirmed'));
    const [ana] = (await s.speakers.findMany({ limit: 50 })).items;
    expect(ana?.perEvent[0]?.status).toBe('confirmed');
    expect(await talksOf(s)).toEqual([['Ana Ferreira']]);
  });

  it('one left unticked is not written; one already on that talk is not taken off by it', async () => {
    const s = await buildIntake();
    await write(s, await send(s, 1, NOTE), ['João Silva']);
    expect(await talksOf(s)).toEqual([[], ['Ana Ferreira']]);
    await write(s, await send(s, 10, NOTE), ['Ana Ferreira']);
    expect(await talksOf(s)).toEqual([[], ['Ana Ferreira', 'João Silva']]);
  });

  it('a change says who it replaces, and where someone moves from', async () => {
    const s = await buildIntake();
    await write(s, await send(s, 1, NOTE));
    const ana = (await s.speakers.findMany({ limit: 50 })).items.find((x) =>
      x.name.startsWith('Ana'),
    );
    await seed(() =>
      s.speakers.updateById(ana?._id ?? '', { preferredName: 'Anita' }, ana?.version ?? 0),
    );
    const p = await send(s, 10, 'talk 1, speaker Anita. Talk 2, speaker Cy Three');
    const f = (await payload(s)).fields;
    expect(f[0]?.display).toContain('now on talk 2');
    expect(f[1]?.replaces).toBe('Ana Ferreira and João Silva');
    await write(s, p);
    expect(await talksOf(s)).toEqual([['Ana Ferreira'], ['Cy Three']]);
  });

  it('a first name alone, and someone who declined, are refused with the reason', async () => {
    const s = await buildIntake();
    await seed(() =>
      s.speakers.insert({
        name: 'Bea Two',
        emails: [],
        handles: {},
        topics: [],
        links: {},
        perEvent: [
          { eventId: s.feb._id, status: 'declined', updatedAt: '2026-12-01T00:00:00.000Z' },
        ],
      }),
    );
    await send(s, 1, 'talk 1, speakers Bea and Bea Two');
    const { fields, notes } = await payload(s);
    expect(fields).toEqual([]);
    expect(notes.join()).toContain('write the full name');
    expect(notes.join()).toContain('declined');
  });

  it('says assignment is not confirmation, before Write and after it, and who is still missing', async () => {
    const s = await buildIntake();
    const p = await send(s, 1, NOTE);
    const said =
      'Not confirmed yet: Ana Ferreira, João Silva. The slide for talk 2 will not be built until they all are.';
    expect((await payload(s)).notes.join()).toContain(said);
    expect(await shown(s)).toContain(said);
    await write(s, p);
    const reply = await shown(s);
    expect(reply).toContain('Written to');
    expect(reply).toContain('does not confirm them');
    expect(reply).toContain(said);
  });

  it('only those still unconfirmed are named; nothing is said once all are', async () => {
    const s = await buildIntake();
    const status = async (name: string) => {
      const sp = (await s.speakers.findMany({ limit: 50 })).items.find((x) => x.name === name);
      await seed(() =>
        s.speakers.updateById(
          sp?._id ?? '',
          {
            perEvent: [
              { eventId: s.feb._id, status: 'confirmed', updatedAt: '2026-12-01T00:00:00.000Z' },
            ],
          },
          sp?.version ?? 0,
        ),
      );
    };
    await write(s, await send(s, 1, NOTE));
    await status('Ana Ferreira');
    // Sent again, with nothing to write: still said.
    await send(s, 10, NOTE);
    const again = (await payload(s)).notes.join();
    expect(again).toContain('Not confirmed yet: João Silva.');
    await status('João Silva');
    await send(s, 20, NOTE);
    expect((await payload(s)).notes.join()).not.toContain('confirm');
  });

  /** What a process that died just now left on the event: its next version claimed, and not reached. */
  const claim = async (s: Harness, at: string) =>
    s.events.ledger.record({
      entity: 'event',
      entityId: s.feb._id,
      versionBefore: s.feb.version,
      versionAfter: s.feb.version + 1,
      at,
      via: 'typed',
      changes: [],
    });
  const press = async (s: Harness, p: string) => {
    for (const field of (await payload(s)).fields.keys())
      await s.tap(50 + field, p, { t: 'toggle', field, to: true });
    await s.tap(70, p, { t: 'write' });
  };

  it('just after a crash: the bot says in a message what happened and what to do; Write then works', async () => {
    const s = await buildIntake({ extraction: { ...NULLS, city: 'Lisbon' } });
    const p = await send(s, 1, 'we meet in Lisbon');
    await claim(s, new Date().toISOString());
    await press(s, p);
    const last = s.api.sent.at(-1)?.text ?? '';
    expect(last).toContain('Something was being written to this event a moment ago');
    expect(last).toContain('press Write again');
    expect(last).not.toMatch(/Error|version|[0-9a-f]{24}/);
    expect((await s.all()).at(-1)?.state).toBe('pending');
    // The minute is up.
    const held = s.events.ledger.entries.find((e) => e.versionAfter === s.feb.version + 1);
    if (held) held.at = '2026-12-16T09:00:00.000Z';
    await s.tap(71, p, { t: 'write' });
    expect((await s.all()).at(-1)?.state).toBe('written');
    expect((await s.admin.find(s.feb._id)).city).toBe('Lisbon');
  });

  it('when a new speaker was already saved: says it is saved in part, and to send it again', async () => {
    const s = await buildIntake();
    const p = await send(s, 1, NOTE);
    await claim(s, new Date().toISOString());
    await press(s, p);
    const text = await shown(s);
    expect(text).toContain('Saved only in part');
    expect(text).toContain('created speaker Ana Ferreira');
    expect(text).toContain('send this again');
    const held = s.events.ledger.entries.find((e) => e.versionAfter === s.feb.version + 1);
    if (held) held.at = '2026-12-16T09:00:00.000Z';
    await write(s, await send(s, 80, NOTE));
    expect((await s.speakers.findMany({ limit: 50 })).items).toHaveLength(2);
    expect(await talksOf(s)).toEqual([[], ['Ana Ferreira', 'João Silva']]);
  });

  it('the bot itself died while saving: "Writing..." becomes words, not before a minute', async () => {
    const s = await buildIntake();
    await send(s, 1, NOTE);
    const p = (await s.all()).at(-1);
    if (!p) throw new Error('no proposal');
    await s.proposals.updateById(p._id, { state: 'writing' }, p.version);
    const since = s.clock.now.toISOString();
    s.clock.now = new Date(Date.now() + 10_000);
    await s.bot.syncOnce(since);
    expect((await s.all()).at(-1)?.state).toBe('writing');
    s.clock.now = new Date(Date.now() + 70_000);
    await s.bot.syncOnce(since);
    expect((await s.all()).at(-1)?.state).toBe('failed');
    expect(s.api.edits.at(-1)?.text).toContain('I was stopped while saving this');
    expect(s.api.edits.at(-1)?.text).toContain('Send the note again');
  });
});
