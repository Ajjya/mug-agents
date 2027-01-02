import { deckPlan, printedFacts } from '../../src/deck/deck-plan.js';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  HandOverBodySchema,
  PublishBodySchema,
  StaleFactsError,
} from '../../src/events/publications.js';
import { ProducedSchema, type Event } from '../../src/domain/event.schema.js';
import { factsOf, listingFacts, postFacts } from '../../src/events/listing-facts.js';
import { readPublishedNote } from '../../src/events/publication-note.js';
import { readiness, renderReadiness, wants, type Readiness } from '../../src/events/readiness.js';
import { loadRecordContext } from '../../src/events/record-context.js';
import { eventWork } from '../../src/events/work-list.js';
import { renderBrief, renderShow, type RecordContext } from '../../src/events/record-view.js';
import { speakerInput } from '../support/fixtures.js';
import { buildIntake, msg, NOW, seed } from '../support/intake-harness.js';

const TZ = 'Europe/Lisbon';
const URL = 'https://example.org/posts/1';
const LUMA = 'https://luma.example/feb';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);
const DECK = {
  sha256: 'ab'.repeat(32),
  modifiedAt: '2026-12-14T09:02:00.000Z',
  by: 'hand' as const,
};
const CHAT = { via: 'agent', source: { kind: 'agent', name: 'the publishing chat' } } as const;

/** February with a venue, a co-host and one confirmed speaker: every output that leaves the system is ready. */
async function world() {
  const h = await buildIntake();
  const { admin, organisations, speakers, feb } = h;
  const org = (name: string, kind: 'venue' | 'user_group', address?: string) =>
    seed(() =>
      organisations.insert({
        name,
        kind,
        contacts: [],
        history: [],
        ...(address ? { address } : {}),
      }),
    );
  const venue = await org('NORVELA', 'venue', 'Rua 1');
  const host = await org('Sprocket Group', 'user_group');
  const person = (name: string, status: 'confirmed' | 'invited') =>
    seed(() =>
      speakers.insert(
        speakerInput({
          name,
          emails: [],
          handles: { linkedin: 'https://linkedin.example/in/ana' },
          perEvent: [{ eventId: feb._id, status, updatedAt: '2026-12-01T00:00:00.000Z' }],
        }),
      ),
    );
  const ana = await person('Ana Ferreira', 'confirmed');
  const bea = await person('Bea Two', 'invited');
  const patch = (p: Parameters<typeof admin.patch>[1]) => seed(() => admin.patch(feb._id, p));
  await patch({
    venueOrganisationId: venue._id,
    venue: { mode: 'physical' },
    coHostOrganisationIds: [host._id],
    startTime: '18:30',
    listing: { description: 'Join us.', foodProvided: true },
    speakers: [
      {
        speakerId: ana._id,
        title: 'Indexes',
        abstract: 'About indexes.',
        photo: { path: 'private/events/x/p.jpg', addedAt: NOW.toISOString(), source: 'sent' },
      },
      { speakerId: bea._id, title: 'Queues' },
    ],
  });
  const load = (e: Event): Promise<RecordContext> =>
    loadRecordContext(e, {
      organisations,
      speakers,
      contacts: () => Promise.resolve([]),
      organiser: { name: 'Organiser' },
      timeZone: TZ,
      missingFiles: () => [],
    });
  const ctx = async () => await load(await admin.find(feb._id));
  const state = async (consumer: string): Promise<Readiness> => {
    const r = readiness(await ctx(), h.clock.now).find((x) => x.consumer === consumer);
    if (!r) throw new Error(`no ${consumer}`);
    return r;
  };
  return { ...h, pubs: h.publications, venue, host, ana, bea, patch, ctx, load, state };
}

describe('produced: the text exists and nothing has gone out', () => {
  it('a post goes ready -> produced -> done, and its files are kept with the event', async () => {
    const w = await world();
    expect((await w.state('Announcement post')).state).toBe('ready');
    const image = join(w.root, 'slide.png');
    writeFileSync(image, PNG);
    await w.pubs.handOver(await w.ctx(), { output: 'announcement', text: 'Come!\n', image }, 'gen');
    expect((await w.state('Announcement post')).state).toBe('produced');
    expect(renderReadiness([await w.state('Announcement post')], await w.ctx())).toContain(
      'Announcement post: produced, not published yet',
    );
    // The image is a copy: the deck's folder may be rebuilt.
    rmSync(image);
    const [item] = await w.pubs.waiting();
    expect(item).toMatchObject({
      eventId: w.feb._id,
      event: 'Vector search in production',
      date: '2027-02-23',
      output: 'announcement',
      state: 'produced',
      text: 'Come!',
      url: null,
      changed: [],
      problem: null,
    });
    expect(isAbsolute(item?.image ?? '')).toBe(true);
    expect(readFileSync(item?.image ?? '')).toEqual(PNG);

    const target = { eventId: w.feb._id, output: 'announcement' as const, url: URL };
    const r = await w.pubs.markPublished({ ...target, at: '2026-12-01T09:00:00Z' }, CHAT);
    expect(r).toMatchObject({ written: true, state: 'done' });
    expect(await w.state('Announcement post')).toMatchObject({ state: 'done', url: URL });
    expect(await w.pubs.waiting()).toEqual([]);
    const e = await w.admin.find(w.feb._id);
    expect(e.handovers).toEqual([]);
    expect(e.produced?.[0]).toMatchObject({
      on: '2026-12-01T09:00:00.000Z',
      text: expect.any(String) as string,
    });

    // Again: nothing written. Another URL: the wrong one is replaced.
    expect((await w.pubs.markPublished(target, CHAT)).written).toBe(false);
    expect((await w.admin.find(w.feb._id)).version).toBe(e.version);
    await w.pubs.markPublished({ ...target, url: `${URL}2` }, CHAT);
    expect((await w.admin.find(w.feb._id)).produced).toHaveLength(1);
    expect(await w.state('Announcement post')).toMatchObject({ url: `${URL}2` });
  });

  it('speaker posts are one each; one whose speaker is no longer confirmed does not wait', async () => {
    const w = await world();
    const post = { output: 'speaker_post' as const, speakerId: w.ana._id };
    await w.pubs.handOver(await w.ctx(), { ...post, text: 'Meet Ana' }, 'gen');
    expect((await w.pubs.waiting())[0]).toMatchObject({
      speaker: 'Ana Ferreira',
      output: 'speaker_post',
    });
    expect(await w.state('Speaker posts')).toMatchObject({ state: 'produced' });
    const sp = await w.speakers.findById(w.ana._id);
    await seed(() =>
      w.speakers.updateById(
        w.ana._id,
        {
          perEvent: [
            { eventId: w.feb._id, status: 'declined', updatedAt: '2026-12-01T00:00:00.000Z' },
          ],
        },
        sp?.version ?? 0,
      ),
    );
    expect(await w.pubs.waiting()).toEqual([]);
  });

  it('refuses, recording nothing: blocked, already out, cancelled, empty, a bank detail, not an image', async () => {
    const w = await world();
    const iban = ['PT50', '0002', '0123', '1234', '5678', '9015', '4'].join(' ');
    const give = async (a: {
      output: 'announcement' | 'speaker_post';
      speakerId?: string;
      text?: string;
      image?: string;
    }) => await w.pubs.handOver(await w.ctx(), { text: 'x', ...a }, 'gen');
    await expect(give({ output: 'speaker_post', speakerId: w.bea._id })).rejects.toThrow(
      'is blocked on',
    );
    await expect(give({ output: 'announcement', text: ' ' })).rejects.toThrow('empty');
    await expect(give({ output: 'announcement', text: `Pay ${iban}` })).rejects.toThrow(
      'bank detail',
    );
    const notImage = join(w.root, 'x.png');
    writeFileSync(notImage, 'text');
    await expect(give({ output: 'announcement', image: notImage })).rejects.toThrow('not a JPEG');
    expect((await w.admin.find(w.feb._id)).handovers).toBeUndefined();
    expect(existsSync(join(w.root, 'private', 'events', w.feb._id, 'outputs'))).toBe(false);
    await w.pubs.markPublished({ eventId: w.feb._id, output: 'announcement', url: URL }, CHAT);
    await expect(give({ output: 'announcement' })).rejects.toThrow('already published');
    await w.patch({ phase: 'cancelled' });
    await expect(give({ output: 'announcement' })).rejects.toThrow('cancelled');
    await expect(
      w.pubs.markPublished({ eventId: w.feb._id, output: 'listing', url: LUMA }, CHAT),
    ).rejects.toThrow('cancelled');
  });

  it('a file that is gone is said, not hidden', async () => {
    const w = await world();
    await w.pubs.handOver(await w.ctx(), { output: 'announcement', text: 'x' }, 'gen');
    rmSync((await w.pubs.waiting())[0]?.textPath ?? '');
    expect((await w.pubs.waiting())[0]).toMatchObject({
      text: null,
      problem: expect.stringContaining('is not where it was recorded') as string,
    });
  });

  it('only a published output has a URL, and it is a web address', () => {
    const on = NOW.toISOString();
    const ok = (p: object) => ProducedSchema.safeParse(p).success;
    // Encoded shape differs only in dates and ids: refusals are what is checked.
    expect(ok({ output: 'event_deck', on: new Date(on), url: URL })).toBe(false);
    expect(ok({ output: 'announcement', on: new Date(on), url: 'ftp://x.example/a' })).toBe(false);
    expect(ok({ output: 'announcement', on: new Date(on), url: URL })).toBe(true);
  });
});

describe('a text from the chat: the text, a slide by name, an output that is ready, and nothing else', () => {
  type World = Awaited<ReturnType<typeof world>>;
  const read = async (w: World) => postFacts(await w.ctx());
  const stale = async (p: Promise<unknown>): Promise<StaleFactsError> => {
    const err: unknown = await p.then(
      () => undefined,
      (e: unknown) => e,
    );
    if (!(err instanceof StaleFactsError)) throw new Error('not refused as stale');
    return err;
  };

  it('waits like any other, with the slide copied; no fact of the record moves, and the facts sent are not kept', async () => {
    const w = await world();
    const path = join(w.root, '02-opening.png');
    writeFileSync(path, PNG);
    w.slides.images.push({ name: '02-opening.png', path, ready: true });
    w.slides.deck = DECK;
    const before = await w.admin.find(w.feb._id);
    const r = await w.pubs.handOverFromChat(w.feb._id, {
      output: 'announcement',
      text: 'Come!',
      slide: '02-opening.png',
      facts: await read(w),
    });
    const imageFrom = {
      slide: '02-opening.png',
      deckSha256: DECK.sha256,
      deckModifiedAt: DECK.modifiedAt,
      deckBy: 'hand',
    };
    expect(r).toMatchObject({
      what: 'the announcement post of Vector search in production',
      imageFrom,
    });
    rmSync(path);
    // The kept copy, by a path the chat can use.
    expect(readFileSync(r.image ?? '')).toEqual(PNG);
    const [item] = await w.pubs.waiting();
    expect(item).toMatchObject({ image: r.image, imageFrom });
    expect(item).toMatchObject({ output: 'announcement', text: 'Come!', changed: [] });
    expect(readFileSync(item?.image ?? '')).toEqual(PNG);
    const after = await w.admin.find(w.feb._id);
    const rest = (e: Event) => ({ ...e, handovers: 0, version: 0, updatedAt: 0 });
    expect(rest(after)).toEqual(rest(before));
    expect(Object.keys(after.handovers?.[0] ?? {}).sort()).toEqual([
      'at',
      'image',
      'imageFrom',
      'output',
      'shown',
      'text',
    ]);
    expect(after.handovers?.[0]?.shown).toContainEqual({
      key: 'startTime',
      label: 'start time',
      value: '18:30',
    });
  });

  it('where the image came from goes with the post when it is published, and the record says if the deck moved on', async () => {
    const w = await world();
    const path = join(w.root, '02-opening.png');
    writeFileSync(path, PNG);
    w.slides.images.push({ name: '02-opening.png', path, ready: true });
    w.slides.deck = DECK;
    await w.pubs.handOverFromChat(w.feb._id, {
      output: 'announcement',
      text: 'Come!',
      slide: '02-opening.png',
      facts: await read(w),
    });
    const with_ = async (deck: RecordContext['deck']) => {
      const ctx = { ...(await w.ctx()), ...(deck === undefined ? {} : { deck }) };
      const post = readiness(ctx, NOW).find((r) => r.consumer === 'Announcement post');
      const list = eventWork(ctx, NOW)?.now.find((l) => l.output === 'announcement')?.text;
      return { show: renderShow(ctx), post, list };
    };
    const same = await with_(DECK);
    expect(same.show).toContain('02-opening.png, from your own edit of the deck (saved 2026-12-');
    expect(same.show).toContain('the deck is still that one');
    expect(same.post).toMatchObject({ state: 'produced', changed: [] });
    const moved = await with_({ ...DECK, sha256: 'c'.repeat(64) });
    expect(moved.show).toContain('the deck has changed since');
    expect(moved.list).toBe(
      'announcement: written, to publish; the deck has changed since its image was made',
    );
    expect((await with_(null)).show).toContain('the deck is not there any more');
    // A drive that cannot be read is not a deck that changed.
    expect(await with_(undefined)).toMatchObject({ post: { changed: [] } });

    await w.pubs.markPublished({ eventId: w.feb._id, output: 'announcement', url: URL }, CHAT);
    const [done] = (await w.admin.find(w.feb._id)).produced ?? [];
    expect(done?.imageFrom).toMatchObject({ deckSha256: DECK.sha256, deckBy: 'hand' });
    expect((await with_({ ...DECK, sha256: 'c'.repeat(64) })).show).toMatch(
      /announcement: .*posts\/1\n {4}image: 02-opening\.png, from your own edit.*has changed since/,
    );
  });

  describe('a post that waits, against the record as it is now', () => {
    const waitingPost = async () => {
      const w = await world();
      await w.pubs.handOverFromChat(w.feb._id, {
        output: 'announcement',
        text: 'At 18:30',
        facts: await read(w),
      });
      await w.pubs.handOverFromChat(w.feb._id, {
        output: 'speaker_post',
        speakerId: w.ana._id,
        text: 'Ana!',
        facts: await read(w),
      });
      const changed = async () =>
        Object.fromEntries((await w.pubs.waiting()).map((i) => [i.output, i.changed]));
      return { ...w, changed };
    };

    it('a changed fact is said in what waits and in the list; changed back, it is gone', async () => {
      const w = await waitingPost();
      expect(await w.changed()).toEqual({ announcement: [], speaker_post: [] });
      await w.patch({ startTime: '19:00' });
      const line = ['start time: 18:30 -> 19:00'];
      expect(await w.changed()).toEqual({ announcement: line, speaker_post: line });
      expect(
        eventWork(await w.ctx(), NOW)?.now.find((l) => l.output === 'announcement')?.text,
      ).toBe('announcement: written, to publish; the record has changed since');
      await w.patch({ startTime: '18:30' });
      expect(await w.changed()).toEqual({ announcement: [], speaker_post: [] });
      // Corrected and sent again, it is compared with what it was corrected to.
      w.clock.now = new Date(w.clock.now.getTime() + 60_000);
      await w.patch({ startTime: '19:00' });
      await w.pubs.handOverFromChat(w.feb._id, {
        output: 'announcement',
        text: 'At 19:00',
        facts: await read(w),
        replace: true,
      });
      expect(await w.changed()).toEqual({ announcement: [], speaker_post: line });
    });

    it("a speaker's post is not stale for another speaker's talk; the announcement is", async () => {
      const w = await waitingPost();
      const e = await w.admin.find(w.feb._id);
      await w.patch({
        speakers: (e.speakers ?? []).map((t) =>
          t.speakerId === w.ana._id ? t : { ...t, title: 'Other' },
        ),
      });
      expect(await w.changed()).toEqual({ announcement: [], speaker_post: [] }); // not confirmed: in no text
      await w.patch({
        speakers: (e.speakers ?? []).map((t) =>
          t.speakerId === w.ana._id ? { ...t, title: 'Joins' } : t,
        ),
      });
      const line = ['Ana Ferreira: title: Indexes -> Joins'];
      expect(await w.changed()).toEqual({ announcement: line, speaker_post: line });
    });

    it('published, it is done: a later change does not reopen it, and its facts are not kept', async () => {
      const w = await waitingPost();
      await w.pubs.markPublished({ eventId: w.feb._id, output: 'announcement', url: URL }, CHAT);
      await w.patch({ startTime: '19:00' });
      expect((await w.state('Announcement post')).state).toBe('done');
      expect(Object.keys(await w.changed())).toEqual(['speaker_post']);
      const [done] = (await w.admin.find(w.feb._id)).produced ?? [];
      expect(done?.shown).toBeUndefined();
    });

    it('its picture too, for what no text has; a corrected text does not take an old picture with it', async () => {
      const w = await world();
      const path = join(w.root, '02-opening.png');
      writeFileSync(path, PNG);
      const offer = async () => {
        const facts = printedFacts(deckPlan(await w.ctx()), 'opening');
        w.slides.images.splice(0, 9, {
          name: '02-opening.png',
          path,
          ready: true,
          shows: { key: 'opening', facts },
        });
      };
      await offer();
      w.slides.deck = DECK;
      const give = async (a: object) => {
        w.clock.now = new Date(w.clock.now.getTime() + 60_000);
        return await w.pubs.handOverFromChat(w.feb._id, {
          output: 'announcement',
          text: 'x',
          facts: await read(w),
          ...a,
        });
      };
      await give({ slide: '02-opening.png' });
      expect((await w.pubs.waiting())[0]?.changed).toEqual([]);
      await w.patch({ displayTitle: 'Vectors' });
      const line = 'on the image, event title: Vector search in production -> Vectors';
      expect((await w.pubs.waiting())[0]?.changed).toEqual([line]);
      await expect(give({ replace: true })).rejects.toThrow(line);
      expect((await w.pubs.waiting())[0]?.text).toBe('x');
      await offer();
      await give({ text: 'y', replace: true, slide: '02-opening.png' });
      expect((await w.pubs.waiting())[0]).toMatchObject({ text: 'y', changed: [] });
      // The same picture with another text keeps being compared.
      await give({ text: 'z', replace: true });
      await w.patch({ displayTitle: 'Vectors, again' });
      expect((await w.pubs.waiting())[0]?.changed).toHaveLength(1);
    });
  });

  describe('the MC script: handed over like a post, never published', () => {
    const ready = async () => {
      const w = await world();
      await w.patch({
        endTime: '21:00',
        runOfShow: [{ kind: 'opening' }, { kind: 'speaker', speakerId: w.ana._id }],
      });
      const give = async (a: object = {}) =>
        await w.pubs.handOverFromChat(w.feb._id, {
          output: 'mc_script',
          text: '18:30 Welcome',
          facts: await read(w),
          ...a,
        });
      return { ...w, give };
    };

    it('waits for a run of show, then its text is kept with the event', async () => {
      const bare = await world();
      await expect(
        bare.pubs.handOverFromChat(bare.feb._id, { output: 'mc_script', text: 'x', facts: [] }),
      ).rejects.toThrow('blocked on a run of show');
      const w = await ready();
      expect(await w.give()).toMatchObject({
        what: 'the MC script of Vector search in production',
      });
      const [item] = await w.pubs.waiting();
      expect(item).toMatchObject({
        output: 'mc_script',
        text: '18:30 Welcome',
        image: null,
        changed: [],
      });
      expect(renderReadiness([await w.state('Run of show / MC script')], await w.ctx())).toContain(
        'written, to read from on the evening',
      );
      await expect(w.give({ text: 'y' })).rejects.toThrow('"replace": true');
      w.clock.now = new Date(w.clock.now.getTime() + 60_000);
      await w.give({ text: 'y', replace: true });
      expect((await w.pubs.waiting())[0]?.text).toBe('y');
    });

    it('has no picture and no address', async () => {
      const w = await ready();
      const path = join(w.root, '02-opening.png');
      writeFileSync(path, PNG);
      w.slides.images.push({ name: '02-opening.png', path, ready: true });
      await expect(w.give({ slide: '02-opening.png' })).rejects.toThrow('has no image');
      expect(await w.pubs.waiting()).toEqual([]);
      const body = { output: 'mc_script', url: URL };
      expect(PublishBodySchema.safeParse(body).success).toBe(false);
    });

    it('is stale when the order, a time or a bio changes; not for what is only on the page', async () => {
      const w = await ready();
      await w.give();
      const changed = async () => (await w.pubs.waiting())[0]?.changed;
      await w.patch({ listing: { description: 'Other words.', foodProvided: true } });
      expect(await changed()).toEqual([]);
      const e = await w.admin.find(w.feb._id);
      await w.patch({
        endTime: '21:30',
        runOfShow: [...(e.runOfShow ?? [])].reverse(),
        speakers: (e.speakers ?? []).map((t) =>
          t.speakerId === w.ana._id ? { ...t, aboutTheAuthor: 'Ana grows leeks.' } : t,
        ),
      });
      const lines = await changed();
      expect(lines).toHaveLength(3);
      expect(lines).toContain('end time: 21:00 -> 21:30');
      expect(lines).toContain('Ana Ferreira: about the author added: Ana grows leeks.');
      expect(lines).toContain('run of show: changed');
    });

    it('the order of the evening is no fact of a post', async () => {
      const w = await ready();
      await w.pubs.handOverFromChat(w.feb._id, {
        output: 'announcement',
        text: 'x',
        facts: await read(w),
      });
      await w.patch({ runOfShow: [{ kind: 'closing' }] });
      expect((await w.pubs.waiting())[0]?.changed).toEqual([]);
    });

    it('the evening over, it waits no more, and the record still has it', async () => {
      const w = await ready();
      await w.give();
      w.clock.now = new Date('2027-03-01T10:00:00Z');
      expect(await w.pubs.waiting()).toEqual([]);
      expect((await w.admin.find(w.feb._id)).handovers?.[0]?.output).toBe('mc_script');
    });
  });

  it('a post is offered whether or not a slide of it was ever drawn', async () => {
    const w = await world();
    w.slides.problem = 'No slides: this event has no deck.';
    expect(eventWork(await w.ctx(), NOW)?.now.map((l) => l.output)).toContain('announcement');
    const facts = await read(w);
    const post = { output: 'announcement' as const, text: 'x', facts };
    await expect(
      w.pubs.handOverFromChat(w.feb._id, { ...post, slide: '02-opening.png' }),
    ).rejects.toThrow('this event has no deck');
    expect(await w.pubs.handOverFromChat(w.feb._id, post)).toMatchObject({
      image: null,
      imageFrom: null,
    });
  });

  it('a fact changed since: refused, naming it with what it was and is, whole; then the corrected text goes in', async () => {
    const w = await world();
    const facts = await read(w);
    const long = `Join us. ${'A long description. '.repeat(10)}`.trim();
    await w.patch({ startTime: '19:00', listing: { description: long, foodProvided: true } });
    const post = { output: 'announcement' as const, text: 'At 18:30' };
    const err = await stale(w.pubs.handOverFromChat(w.feb._id, { ...post, facts }));
    expect(err.message).toContain('start time: 18:30 -> 19:00');
    expect(err.changed).toEqual([
      { key: 'startTime', label: 'start time', was: '18:30', now: '19:00' },
      { key: 'description', label: 'description', was: 'Join us.', now: long },
    ]);
    expect(await w.pubs.waiting()).toEqual([]);
    await w.pubs.handOverFromChat(w.feb._id, { ...post, text: 'At 19:00', facts: err.facts });
    expect((await w.pubs.waiting())[0]?.text).toBe('At 19:00');
  });

  it('a fact that came, or went, is named too; so is the registration link a post carries', async () => {
    const w = await world();
    const facts = await read(w);
    await w.pubs.markPublished({ eventId: w.feb._id, output: 'listing', url: LUMA }, CHAT);
    await w.patch({ coHostOrganisationIds: [] });
    const err = await stale(
      w.pubs.handOverFromChat(w.feb._id, { output: 'announcement', text: 'x', facts }),
    );
    expect(err.changed).toMatchObject([
      { label: 'co-host', was: 'Sprocket Group', now: null },
      { label: 'registration link', was: null, now: LUMA },
    ]);
    // Facts left out, or made up, never pass for the record's.
    await stale(
      w.pubs.handOverFromChat(w.feb._id, { output: 'announcement', text: 'x', facts: [] }),
    );
  });

  it("only what the text can be wrong about: another speaker's talk does not refuse a speaker's post", async () => {
    const w = await world();
    const sp = await w.speakers.findById(w.bea._id);
    const perEvent = [
      { eventId: w.feb._id, status: 'confirmed' as const, updatedAt: '2026-12-01T00:00:00.000Z' },
    ];
    const facts = await read(w);
    await seed(() => w.speakers.updateById(w.bea._id, { perEvent }, sp?.version ?? 0));
    await stale(w.pubs.handOverFromChat(w.feb._id, { output: 'announcement', text: 'x', facts }));
    const ana = { output: 'speaker_post' as const, speakerId: w.ana._id };
    await w.pubs.handOverFromChat(w.feb._id, { ...ana, text: 'Meet Ana', facts });
    expect((await w.pubs.waiting())[0]).toMatchObject({ speaker: 'Ana Ferreira' });
    expect(factsOf(ana, facts).some((f) => f.label === 'Ana Ferreira: title')).toBe(true);
  });

  it('only a ready output: not one that is blocked, waits already, is up, or is cancelled', async () => {
    const w = await world();
    const give = async (a: object = {}) =>
      await w.pubs.handOverFromChat(w.feb._id, {
        output: 'announcement',
        text: 'x',
        facts: await read(w),
        ...a,
      });
    await expect(give({ output: 'speaker_post', speakerId: w.bea._id })).rejects.toThrow('blocked');
    await expect(give({ output: 'speaker_post' })).rejects.toThrow('names its speaker');
    await give();
    await expect(give({ text: 'other' })).rejects.toThrow('is already here');
    expect((await w.pubs.waiting())[0]?.text).toBe('x');
    await w.pubs.markPublished({ eventId: w.feb._id, output: 'listing', url: LUMA }, CHAT);
    await expect(give({ output: 'listing' })).rejects.toThrow('nothing to hand over');
    // Out of date: the way out is said, and it works.
    await w.patch({ startTime: '19:00' });
    await expect(give({ output: 'listing', replace: true })).rejects.toThrow(
      'the organiser tells the bot that it is published, with its link',
    );
    await w.pubs.markPublished({ eventId: w.feb._id, output: 'listing', url: LUMA }, CHAT);
    expect((await w.state('Listing (Luma)')).state).toBe('live');
    await w.patch({ phase: 'cancelled' });
    await expect(give()).rejects.toThrow('cancelled');
  });

  it('a waiting text is replaced when the chat says so: its picture stays, unless another slide is named', async () => {
    const w = await world();
    const path = join(w.root, 'x.png');
    writeFileSync(path, PNG);
    const [one, two] = ['02-opening.png', '03-talk-1-ana-ferreira.png'];
    w.slides.images.push({ name: one, path, ready: true }, { name: two, path, ready: true });
    w.slides.deck = DECK;
    const give = async (a: object) =>
      await w.pubs.handOverFromChat(w.feb._id, {
        output: 'announcement',
        text: 'x',
        facts: await read(w),
        ...a,
      });
    await give({ text: 'first', slide: one });
    await expect(give({ text: 'second' })).rejects.toThrow('"replace": true');
    w.clock.now = new Date(w.clock.now.getTime() + 60_000);
    expect((await give({ text: 'second', replace: true })).imageFrom?.slide).toBe(one);
    let items = await w.pubs.waiting();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ text: 'second', problem: null });
    expect(readFileSync(items[0]?.image ?? '')).toEqual(PNG);
    w.clock.now = new Date(w.clock.now.getTime() + 60_000);
    await give({ text: 'third', slide: two, replace: true });
    items = await w.pubs.waiting();
    expect(items[0]).toMatchObject({ text: 'third', imageFrom: { slide: two } });
    // Still checked against the record; a picture that went is not lost in silence.
    await stale(give({ text: 'fourth', replace: true, facts: [] }));
    rmSync(items[0]?.image ?? '');
    await expect(give({ text: 'fourth', replace: true })).rejects.toThrow('Name a slide');
    // Once it is out there is nothing to replace.
    await w.pubs.markPublished({ eventId: w.feb._id, output: 'announcement', url: URL }, CHAT);
    await expect(give({ text: 'fifth', replace: true })).rejects.toThrow('already published');
  });

  it('a slide is one of the names given, ready, and never a path', async () => {
    const w = await world();
    const secret = join(w.root, 'secret.png');
    writeFileSync(secret, PNG);
    w.slides.images.push(
      { name: '02-opening.png', path: secret, ready: true },
      { name: '03-talk-1-NOT-READY.png', path: secret, ready: false },
    );
    const facts = await read(w);
    for (const [slide, why] of [
      [secret, 'There is no slide'],
      ['../secret.png', 'There is no slide'],
      ['03-talk-1-NOT-READY.png', 'is not ready'],
    ] as const)
      await expect(
        w.pubs.handOverFromChat(w.feb._id, { output: 'announcement', text: 'x', slide, facts }),
      ).rejects.toThrow(why);
    expect(await w.pubs.waiting()).toEqual([]);
  });

  it('the body has these six fields; any other, a field of the record above all, is refused', () => {
    const body = { output: 'announcement', text: 'x', facts: [] };
    const ok = (b: object) => HandOverBodySchema.safeParse(b).success;
    expect(ok(body)).toBe(true);
    expect(Object.keys(HandOverBodySchema.shape).sort()).toEqual([
      'facts',
      'output',
      'replace',
      'slide',
      'speakerId',
      'text',
    ]);
    for (const more of [
      { startTime: '19:00' },
      { title: 'Renamed' },
      { url: URL },
      { image: '/etc/hosts' },
      { output: 'expense_report' },
      { output: 'event_deck' },
      { facts: undefined },
    ])
      expect({ more, ok: ok({ ...body, ...more }) }).toEqual({ more, ok: false });
  });
});

describe('the Luma page: created once, then live or out of date, never done before the event', () => {
  async function live() {
    const w = await world();
    await w.pubs.handOver(await w.ctx(), { output: 'listing', text: 'The page' }, 'gen');
    expect((await w.state('Listing (Luma)')).state).toBe('produced');
    const r = await w.pubs.markPublished(
      { eventId: w.feb._id, output: 'listing', url: LUMA },
      CHAT,
    );
    expect(r.state).toBe('live');
    return w;
  }

  it('a changed fact puts it out of date and says which; marking the update makes it live; so does changing it back', async () => {
    const w = await live();
    await w.patch({ startTime: '19:00' });
    expect(await w.state('Listing (Luma)')).toMatchObject({
      state: 'outdated',
      url: LUMA,
      changed: ['start time: 18:30 -> 19:00'],
    });
    expect((await w.pubs.waiting())[0]).toMatchObject({ state: 'outdated', url: LUMA, text: null });
    const mark = { eventId: w.feb._id, output: 'listing' as const, url: LUMA };
    expect(await w.pubs.markPublished(mark, CHAT)).toMatchObject({ written: true, state: 'live' });
    expect(await w.pubs.waiting()).toEqual([]);
    await w.patch({ startTime: '20:00' });
    expect((await w.state('Listing (Luma)')).state).toBe('outdated');
    await w.patch({ startTime: '19:00' });
    expect((await w.state('Listing (Luma)')).state).toBe('live');
  });

  it('facts that do not live on the event count too: the address, the co-host, a speaker confirmed or renamed', async () => {
    const w = await live();
    const changed = async () => {
      const r = await w.state('Listing (Luma)');
      return r.state === 'outdated' ? r.changed : [];
    };
    const org = await w.organisations.findById(w.venue._id);
    await seed(() =>
      w.organisations.updateById(w.venue._id, { address: 'Rua 2' }, org?.version ?? 0),
    );
    expect(await changed()).toEqual(['venue address: Rua 1 -> Rua 2']);
    const bea = await w.speakers.findById(w.bea._id);
    await seed(() =>
      w.speakers.updateById(
        w.bea._id,
        {
          perEvent: [
            { eventId: w.feb._id, status: 'confirmed', updatedAt: '2026-12-01T00:00:00.000Z' },
          ],
        },
        bea?.version ?? 0,
      ),
    );
    // One line for a speaker, not one per field of their talk.
    expect(await changed()).toContain('speaker added: Bea Two');
    expect(await changed()).toHaveLength(2);
    await w.patch({ coHostOrganisationIds: [] });
    expect(await changed()).toContain('co-host removed: Sprocket Group');
  });

  it('what is not on the page does not touch it', async () => {
    const w = await live();
    await w.patch((e) => ({
      capacity: { value: 80 },
      city: 'Lisbon',
      notes: 'more',
      displayTitle: 'Short',
      runOfShow: [{ kind: 'opening' }],
      listing: { ...e.listing, registrationUrl: LUMA },
    }));
    expect((await w.state('Listing (Luma)')).state).toBe('live');
  });

  it('a fact changed between writing the text and publishing it: the page is out of date at once', async () => {
    const w = await world();
    await w.pubs.handOver(await w.ctx(), { output: 'listing', text: 'The page' }, 'gen');
    await w.patch({ startTime: '19:00' });
    expect((await w.pubs.waiting())[0]).toMatchObject({
      state: 'produced',
      changed: ['start time: 18:30 -> 19:00'],
    });
    const mark = { eventId: w.feb._id, output: 'listing' as const, url: LUMA };
    expect((await w.pubs.markPublished(mark, CHAT)).state).toBe('outdated');
  });

  it('an update with new text ready: the text comes with the item', async () => {
    const w = await live();
    await w.patch({ startTime: '19:00' });
    w.clock.now = new Date(NOW.getTime() + 60_000);
    await w.pubs.handOver(await w.ctx(), { output: 'listing', text: 'The new page' }, 'gen');
    expect(await w.pubs.waiting()).toMatchObject([{ state: 'outdated', text: 'The new page' }]);
    await w.pubs.markPublished({ eventId: w.feb._id, output: 'listing', url: LUMA }, CHAT);
    expect((await w.state('Listing (Luma)')).state).toBe('live');
  });

  it('a live page goes on reading its facts from mail; once the event is over it is done', async () => {
    const w = await live();
    const start = wants(await w.ctx(), NOW).find((x) => x.key === 'startTime');
    expect(start?.consumers).toContain('Listing (Luma)');
    await w.patch({ startTime: '19:00' });
    const after = readiness(await w.ctx(), new Date('2027-03-10T00:00:00Z'));
    expect(after.find((r) => r.consumer === 'Listing (Luma)')).toMatchObject({
      state: 'done',
      url: LUMA,
    });
  });

  it('every fact on the page is a stored string: it survives being written to the record', async () => {
    const w = await live();
    const e = await w.admin.find(w.feb._id);
    expect(e.produced?.[0]?.shown).toEqual(listingFacts(await w.ctx()));
  });
});

describe('the route of the chat: only what was handed over and waits', () => {
  const post = { output: 'announcement' as const, url: URL };
  const setup = async () => {
    const w = await world();
    const chat = (a: object = {}) =>
      w.pubs.markPublishedFromChat({ eventId: w.feb._id, ...post, ...a }, CHAT);
    /** Refused with these words, and the record is as it was. */
    const refused = async (a: object, ...words: string[]) => {
      const before = await w.admin.find(w.feb._id);
      const err: unknown = await chat(a).catch((e: unknown) => e);
      for (const x of [...words, 'Nothing was recorded', 'tells the bot'])
        expect((err as Error).message).toContain(x);
      expect(await w.admin.find(w.feb._id)).toEqual(before);
    };
    return { ...w, chat, refused };
  };

  it('never handed over: refused, ready or blocked, each output', async () => {
    const w = await setup();
    await w.refused({}, 'was never handed over', `POST /api/events/${w.feb._id}/handover`);
    await w.refused({ output: 'listing', url: LUMA }, 'was never handed over');
    await w.refused({ output: 'speaker_post', speakerId: w.bea._id }, 'never handed', 'blocked on');
    // One speaker's text is not another's.
    await w.pubs.handOver(
      await w.ctx(),
      { output: 'speaker_post', speakerId: w.ana._id, text: 'Ana' },
      'gen',
    );
    await w.refused({ output: 'speaker_post', speakerId: w.bea._id }, 'never handed');
    expect(await w.chat({ output: 'speaker_post', speakerId: w.ana._id })).toMatchObject({
      written: true,
    });
    w.clock.now = new Date('2027-02-24T09:00:00Z');
    await w.refused({ output: 'thank_you_post' }, 'never handed over');
  });

  it('handed over, and blocked since or its event over: it does not wait, and is refused', async () => {
    const w = await setup();
    await w.pubs.handOver(await w.ctx(), { output: 'announcement', text: 'x' }, 'gen');
    const e = await w.admin.find(w.feb._id);
    await w.patch({ speakers: [] });
    await w.refused({}, 'does not wait any more', 'blocked on a confirmed speaker');
    await w.patch({ speakers: e.speakers ?? [] });
    w.clock.now = new Date('2027-03-01T10:00:00Z');
    await w.refused({}, 'does not wait any more', 'the event is over');
  });

  it('once recorded: the same call changes nothing, another address is refused', async () => {
    const w = await setup();
    await w.pubs.handOver(await w.ctx(), { output: 'announcement', text: 'x' }, 'gen');
    expect(await w.chat()).toMatchObject({ written: true, state: 'done' });
    expect(await w.chat()).toMatchObject({ written: false, state: 'done', url: URL });
    await w.refused({ url: `${URL}2` }, `already recorded as published, at ${URL}`);
  });

  it('two calls at once: one text is recorded once', async () => {
    const w = await setup();
    await w.pubs.handOver(await w.ctx(), { output: 'announcement', text: 'x' }, 'gen');
    const both = await Promise.allSettled([w.chat(), w.chat({ url: `${URL}2` })]);
    expect(both.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await w.admin.find(w.feb._id)).produced).toHaveLength(1);
  });

  it('a Luma page out of date: refused with no new text, taken with one; the organiser says it to the bot', async () => {
    const w = await setup();
    const page = { output: 'listing', url: LUMA };
    await w.pubs.handOver(await w.ctx(), { output: 'listing', text: 'The page' }, 'gen');
    expect(await w.chat(page)).toMatchObject({ state: 'live' });
    await w.patch({ startTime: '19:00' });
    await w.refused(page, 'out of date, and no new text of it waits');
    await w.bot.handle(msg(1, `The February Luma page is published ${LUMA}`));
    expect((await w.state('Listing (Luma)')).state).toBe('live');
    await w.patch({ startTime: '20:00' });
    w.clock.now = new Date(w.clock.now.getTime() + 60_000);
    await w.pubs.handOver(await w.ctx(), { output: 'listing', text: 'New' }, 'gen');
    expect(await w.chat(page)).toMatchObject({ written: true, state: 'live' });
  });

  it('the bot takes what was done by hand: an announcement, and the thank-you of a past event', async () => {
    const w = await setup();
    await w.refused({}, 'never handed over');
    await w.bot.handle(msg(1, `the February announcement is published, ${URL}`));
    expect(w.api.last()).toContain('Marked published: the announcement post');
    w.clock.now = new Date('2027-02-24T09:00:00Z');
    await w.refused({ output: 'thank_you_post' }, 'never handed over');
    expect(
      await w.pubs.typed(
        `The February thank-you post is published, ${URL}`,
        w.clock.now.toISOString(),
      ),
    ).toContain('Marked published: the thank-you post');
    expect((await w.admin.find(w.feb._id)).handovers ?? []).toEqual([]);
    expect(await w.state('Thank-you post')).toMatchObject({ state: 'done', url: URL });
  });
});

describe('the same, typed to the bot', () => {
  it('"the February announcement is published, <url>": marked at once, no proposal, no model', async () => {
    const w = await world();
    await w.pubs.handOver(await w.ctx(), { output: 'announcement', text: 'x' }, 'gen');
    const text = `the February announcement is published, ${URL}`;
    await w.bot.handle(msg(1, text));
    expect(w.api.last()).toBe(
      `Marked published: the announcement post of Vector search in production, ${dayOf(NOW)}.\n${URL}`,
    );
    expect(await w.all()).toEqual([]);
    expect(w.extracted).toEqual([]);
    expect(await w.pubs.waiting()).toEqual([]);
    await w.bot.handle(msg(1, text));
    expect(w.api.last()).toContain('Already marked published');
  });

  it('a speaker by first name, the Luma page, and "the post" when only one waits', async () => {
    const w = await world();
    await w.bot.handle(msg(1, `Ana's post is live ${URL}`));
    expect(w.api.last()).toContain('the post about Ana Ferreira');
    await w.bot.handle(msg(2, `Luma page for February created: ${LUMA}`));
    expect(await w.state('Listing (Luma)')).toMatchObject({ state: 'live', url: LUMA });
    await w.pubs.handOver(await w.ctx(), { output: 'announcement', text: 'x' }, 'gen');
    await w.bot.handle(msg(3, `Posted the february post ${URL}`));
    expect(w.api.last()).toContain('the announcement post');
  });

  it('not clear which: asks, and writes nothing', async () => {
    const w = await world();
    const before = (await w.admin.find(w.feb._id)).version;
    for (const text of [
      `the February post is published, ${URL}`,
      `the November announcement is published, ${URL}`,
      `the Febuary announcement is published, ${URL}`,
    ]) {
      await w.bot.handle(msg(1, text));
      expect(w.api.last()).toContain('Nothing was marked');
    }
    expect((await w.admin.find(w.feb._id)).version).toBe(before);
    await seed(() =>
      w.admin.create({
        title: 'Another evening',
        phase: 'planning',
        date: '2027-02-10T18:00:00.000Z',
        coHostOrganisationIds: [],
        agenda: [],
      }),
    );
    await w.bot.handle(msg(2, `the February announcement is published, ${URL}`));
    expect(w.api.last()).toContain('Which event?');
  });

  it('anything else is a note, as before', async () => {
    for (const text of [
      `the February announcement is not published yet, ${URL}`,
      `is the February announcement published? ${URL}`,
      'the February announcement is published',
      `NORVELA fits 60 people, see ${URL}`,
      `the announcement will be published tomorrow ${URL}`,
      `the announcement is published ${URL} and ${LUMA}`,
    ])
      expect({ text, read: readPublishedNote(text) }).toEqual({ text, read: undefined });
    const w = await world();
    await w.bot.handle(
      msg(
        1,
        `NORVELA told me capacity is 60, parking free, and the announcement is published ${URL}`,
      ),
    );
    expect(await w.all()).toHaveLength(1);
  });
});

const dayOf = (d: Date): string =>
  d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });

describe('the thank-you post: owed once the event has been', () => {
  const THANKS = { output: 'thank_you_post' as const, text: 'Thank you all.' };
  const AFTER = new Date('2027-02-24T09:00:00Z');
  async function after() {
    const w = await world();
    w.clock.now = AFTER;
    return w;
  }

  it('before the event it waits for the day: no text is taken, and nothing is marked, by any way in', async () => {
    const w = await world();
    expect(await w.state('Thank-you post')).toMatchObject({
      state: 'blocked',
      blockedBy: [{ owner: 'the event day' }],
    });
    const facts = postFacts(await w.ctx());
    await expect(w.pubs.handOverFromChat(w.feb._id, { ...THANKS, facts })).rejects.toThrow(
      'blocked on the event day',
    );
    await expect(
      w.pubs.markPublished({ eventId: w.feb._id, output: 'thank_you_post', url: URL }, CHAT),
    ).rejects.toThrow('has not happened yet');
    expect(
      await w.pubs.typed(`The February thank-you post is published, ${URL}`, NOW.toISOString()),
    ).toContain('I know no past event');
    expect((await w.admin.find(w.feb._id)).produced ?? []).toEqual([]);
  });

  it('ready -> produced -> done, from the chat and then the phone', async () => {
    const w = await after();
    expect(await w.state('Thank-you post')).toMatchObject({
      state: 'ready',
      toFill: ['how many people came (the outcome)'],
    });
    await w.pubs.handOverFromChat(w.feb._id, { ...THANKS, facts: postFacts(await w.ctx()) });
    expect(await w.pubs.waiting()).toMatchObject([
      { output: 'thank_you_post', state: 'produced', text: 'Thank you all.' },
    ]);
    const said = await w.pubs.typed(
      `The February thank-you post is published, ${URL}`,
      AFTER.toISOString(),
    );
    expect(said).toContain('Marked published: the thank-you post of');
    expect(await w.state('Thank-you post')).toMatchObject({ state: 'done', url: URL });
    expect(await w.pubs.waiting()).toEqual([]);
  });

  it('with no speaker to thank it is blocked, not ready', async () => {
    const w = await after();
    await w.patch({ speakers: [] });
    expect(await w.state('Thank-you post')).toMatchObject({
      state: 'blocked',
      blockedBy: [{ short: 'a confirmed speaker' }],
    });
  });

  it('refused for what a thank-you says: who came, a title. Not for an abstract or the way to register', async () => {
    const w = await after();
    await w.patch({ outcome: { attendance: 40, wentWell: 'a', wentBadly: 'b' } });
    const facts = postFacts(await w.ctx());
    expect(JSON.stringify(facts)).not.toContain('went');
    await w.patch((e) => ({
      outcome: { attendance: 45, wentWell: 'a', wentBadly: 'b' },
      listing: { ...e.listing, registrationUrl: LUMA, description: 'Other' },
      speakers: e.speakers?.map((t) => ({ ...t, abstract: 'Other' })),
    }));
    const err = await w.pubs
      .handOverFromChat(w.feb._id, { ...THANKS, facts })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StaleFactsError);
    expect((err as StaleFactsError).changed).toEqual([
      { key: 'attendance', label: 'attendance', was: '40', now: '45' },
    ]);
  });

  it('typed: "the post" is the thank-you that waits; the other outputs of a past event stay out of reach', async () => {
    const w = await after();
    const none = await w.pubs.typed(
      `The February announcement is published, ${URL}`,
      AFTER.toISOString(),
    );
    expect(none).toContain('I know no upcoming event');
    await w.pubs.handOver(await w.ctx(), THANKS, 'gen');
    const said = await w.pubs.typed(`The February post is published, ${URL}`, AFTER.toISOString());
    expect(said).toContain('the thank-you post of');
  });

  it('typed, with two past events: the one whose thank-you waits, or it asks', async () => {
    const w = await after();
    const older = await seed(() =>
      w.events.insert({
        title: 'Queues at night',
        phase: 'done',
        date: '2027-01-20T18:30:00.000Z',
        coHostOrganisationIds: [],
        agenda: [],
      }),
    );
    const say = () => w.pubs.typed(`The thank-you post is published, ${URL}`, AFTER.toISOString());
    expect(await say()).toContain('Which event?');
    await w.pubs.handOver(await w.ctx(), THANKS, 'gen');
    expect(await say()).toContain('the thank-you post of');
    expect((await w.admin.find(older._id)).produced ?? []).toEqual([]);
  });

  it.each([
    [`The thank-you is live: ${URL}`, 'thank_you_post'],
    [`Thanks post published ${URL}`, 'thank_you_post'],
    [`The November thank you post is out ${URL}`, 'thank_you_post'],
    [`The post is published, thank you! ${URL}`, 'post'],
    [`The announcement is published, thanks ${URL}`, 'announcement'],
  ])('%s', (text, what) => {
    expect(readPublishedNote(text)?.what).toBe(what);
  });
});

describe('the registration link of the announcement', () => {
  it('is the published Luma page, unless the record has another', async () => {
    const w = await world();
    const toFill = async () => {
      const r = await w.state('Announcement post');
      return r.state === 'ready' ? r.toFill : [];
    };
    expect(await toFill()).toContain('registration link');
    await w.pubs.markPublished({ eventId: w.feb._id, output: 'listing', url: LUMA }, CHAT);
    expect(await toFill()).not.toContain('registration link');
    expect(renderBrief(await w.ctx())).toContain(`Register: ${LUMA}`);
    await w.patch((e) => ({ listing: { ...e.listing, registrationUrl: URL } }));
    expect(renderBrief(await w.ctx())).toContain(`Register: ${URL}`);
  });
});
