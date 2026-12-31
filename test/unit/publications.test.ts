import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProducedSchema, type Event } from '../../src/domain/event.schema.js';
import { listingFacts } from '../../src/events/listing-facts.js';
import { readPublishedNote } from '../../src/events/publication-note.js';
import { waitingLine } from '../../src/events/publications.js';
import { readiness, renderReadiness, wants, type Readiness } from '../../src/events/readiness.js';
import { loadRecordContext } from '../../src/events/record-context.js';
import { renderBrief, type RecordContext } from '../../src/events/record-view.js';
import { renderDigest } from '../../src/intake/daily.js';
import { speakerInput } from '../support/fixtures.js';
import { buildIntake, msg, NOW, seed } from '../support/intake-harness.js';

const TZ = 'Europe/Lisbon';
const URL = 'https://example.org/posts/1';
const LUMA = 'https://luma.example/feb';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);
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
    expect(renderReadiness([await w.state('Announcement post')])).toContain(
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

describe('the daily line: counts only, absent when nothing waits', () => {
  const post = { output: 'announcement', state: 'produced' } as const;
  const page = { output: 'listing', state: 'produced' } as const;
  it.each([
    [[], undefined],
    [
      [post, { ...post, output: 'speaker_post' as const }, page],
      '2 posts waiting to publish · Luma page not created yet',
    ],
    [[post], '1 post waiting to publish'],
    [[{ ...page, state: 'outdated' as const }], 'Luma page out of date'],
    [[page, page], '2 Luma pages not created yet'],
  ])('%j', (items, line) => {
    expect(waitingLine(items)).toBe(line);
  });

  it('is the last line of the digest, or not there', () => {
    const f = {
      day: '2026-12-17',
      stored: 0,
      linked: 0,
      age: { stale: false, days: 1, line: '' },
      pass: 0,
      failed: [],
    };
    const without = renderDigest(f);
    expect(renderDigest({ ...f, waiting: '1 post waiting to publish' })).toBe(
      `${without}\n1 post waiting to publish`,
    );
  });
});
