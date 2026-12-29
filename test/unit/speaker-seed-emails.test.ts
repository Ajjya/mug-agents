import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NotGitIgnoredError } from '../../src/privacy/git-ignored.js';
import { seedSpeakers } from '../../src/retrieval/seed-speakers.js';
import { ignoredTmpDir, plainTmpDir } from '../support/ignored-tmp.js';
import { FIXTURE_WRITES, InMemorySpeakersRepository } from '../support/in-memory.repositories.js';
import { buildInboxHarness } from '../support/inbox-harness.js';
import { inboundInput } from '../support/inbox-fixtures.js';

/**
 * The speakers seed carries addresses the organiser KNOWS (seeded: a claim), beside the ones adopt-address reads
 * from a message (adopted: evidence). Both are recorded, per address. Fictional people on ordinary-looking domains:
 * a reserved domain is refused in a seed by design.
 */

type Entry = Record<string, unknown> & { handle: string };
const SAMPLE = 'corpus/sample';
const sampleSeed = (): Entry[] =>
  (JSON.parse(readFileSync(join(SAMPLE, 'speakers.seed.json'), 'utf8')) as { speakers: Entry[] })
    .speakers;

/** A copy of the sample corpus in a git-ignored temp folder, its seed edited by `edit`. */
function corpus(edit: (speakers: Entry[]) => Entry[], dir = ignoredTmpDir('seed-')): string {
  cpSync(SAMPLE, dir, { recursive: true });
  writeSeed(dir, edit);
  return dir;
}
function writeSeed(dir: string, edit: (speakers: Entry[]) => Entry[]): void {
  writeFileSync(join(dir, 'speakers.seed.json'), JSON.stringify({ speakers: edit(sampleSeed()) }));
}
const withEmails =
  (byHandle: Record<string, string[]>) =>
  (speakers: Entry[]): Entry[] =>
    speakers.map((s) => (byHandle[s.handle] ? { ...s, emails: byHandle[s.handle] } : s));

const NOW = new Date('2026-12-06T10:00:00.000Z');

describe('the seed accepts the addresses the organiser knows', () => {
  it('seeds them, normalised like an adopted address, and records each as seeded', async () => {
    const repo = new InMemorySpeakersRepository(FIXTURE_WRITES);
    const dir = corpus(withEmails({ 'zara-quillfeather': ['  Zara@Quillfeather-Labs.PT '] }));
    const r = await seedSpeakers(dir, repo, { now: NOW });
    expect(r.addressesSeeded).toEqual(['zara-quillfeather zara@quillfeather-labs.pt']);
    expect(r.conflicts).toEqual([]);
    const zara = await repo.findByHandle('zara-quillfeather');
    expect(zara?.emails).toEqual(['zara@quillfeather-labs.pt']);
    expect(zara?.emailSources).toEqual([
      { address: 'zara@quillfeather-labs.pt', source: 'seeded', at: NOW.toISOString() },
    ]);
    // Idempotent: the same file again seeds nothing and changes nothing.
    const again = await seedSpeakers(dir, repo, { now: new Date('2027-01-01T00:00:00.000Z') });
    expect(again.addressesSeeded).toEqual([]);
    expect((await repo.findByHandle('zara-quillfeather'))?.emailSources).toEqual(
      zara?.emailSources,
    );
  });

  it.each([
    ['not an address', 'zara at quillfeather', /not a valid email address/],
    ['a reserved domain', 'zara@speakers.invalid', /reserved domain/],
    ['a reserved .example', 'zara@seed.example', /reserved domain/],
  ])('refuses %s, naming the speaker, and writes nothing', async (_n, address, why) => {
    const repo = new InMemorySpeakersRepository(FIXTURE_WRITES);
    const dir = corpus(withEmails({ 'zara-quillfeather': [address] }));
    await expect(seedSpeakers(dir, repo)).rejects.toThrow(why);
    await expect(seedSpeakers(dir, repo)).rejects.toThrow(/zara-quillfeather/);
    expect(await repo.count()).toBe(0);
  });

  it('refuses one address seeded for two people, and one listed twice', async () => {
    const repo = new InMemorySpeakersRepository(FIXTURE_WRITES);
    const two = corpus(
      withEmails({
        'zara-quillfeather': ['shared@quillfeather-labs.pt'],
        'otto-brambleworth': ['Shared@quillfeather-labs.pt'],
      }),
    );
    await expect(seedSpeakers(two, repo)).rejects.toThrow(
      /seeded for both zara-quillfeather and otto-brambleworth/,
    );
    const twice = corpus(
      withEmails({ 'zara-quillfeather': ['z@quillfeather-labs.pt', 'Z@quillfeather-labs.pt'] }),
    );
    await expect(seedSpeakers(twice, repo)).rejects.toThrow(/listed twice/);
    expect(await repo.count()).toBe(0);
  });

  it('a seed file that holds addresses must be git-ignored: refused, nothing written', async () => {
    const repo = new InMemorySpeakersRepository(FIXTURE_WRITES);
    const dir = corpus(
      withEmails({ 'zara-quillfeather': ['zara@quillfeather-labs.pt'] }),
      plainTmpDir(),
    );
    await expect(seedSpeakers(dir, repo)).rejects.toBeInstanceOf(NotGitIgnoredError);
    expect(await repo.count()).toBe(0);
    // Without addresses the same place is fine (the sample seed is tracked, and holds none).
    writeSeed(dir, (s) => s);
    await expect(seedSpeakers(dir, repo)).resolves.toMatchObject({ addressesSeeded: [] });
  });
});

describe('seeded is a claim, adopted is evidence: both kept, conflicts said, not resolved', () => {
  async function adoptedWorld() {
    const h = buildInboxHarness();
    const dir = corpus((s) => s);
    await seedSpeakers(dir, h.repos.speakers);
    const otto = await h.repos.speakers.findByHandle('otto-brambleworth');
    if (!otto) throw new Error('no otto');
    return { h, dir, otto };
  }

  it('an address another speaker already has (adopted) is a conflict: printed, and neither speaker changes', async () => {
    const repo = new InMemorySpeakersRepository(FIXTURE_WRITES);
    const dir = corpus((s) => s);
    await seedSpeakers(dir, repo);
    const otto = await repo.findByHandle('otto-brambleworth');
    if (!otto) throw new Error('no otto');
    await repo.updateWithRetry(otto._id, () => ({
      emails: ['zq@quillfeather-labs.pt'],
      emailSources: [
        {
          address: 'zq@quillfeather-labs.pt',
          source: 'adopted',
          at: '2026-11-01T00:00:00.000Z',
          fromMessageId: 'a'.repeat(24),
        },
      ],
    }));
    writeSeed(dir, withEmails({ 'zara-quillfeather': ['zq@quillfeather-labs.pt'] }));
    const r = await seedSpeakers(dir, repo);
    expect(r.addressesSeeded).toEqual([]);
    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0]).toMatch(
      /zq@quillfeather-labs\.pt: the seed gives it to zara-quillfeather, but speaker otto-brambleworth .* adopted from message a{24}/,
    );
    expect((await repo.findByHandle('zara-quillfeather'))?.emails).toEqual([]);
    expect((await repo.findByHandle('otto-brambleworth'))?.emails).toEqual([
      'zq@quillfeather-labs.pt',
    ]);
  });

  it('seeded and adopted on the same person agree: both recorded; withdrawing the claim keeps the evidence', async () => {
    const repo = new InMemorySpeakersRepository(FIXTURE_WRITES);
    const dir = corpus(withEmails({ 'zara-quillfeather': ['zara@quillfeather-labs.pt'] }));
    await seedSpeakers(dir, repo, { now: NOW });
    const zara = await repo.findByHandle('zara-quillfeather');
    if (!zara) throw new Error('no zara');
    await repo.updateWithRetry(zara._id, (s) => ({
      emailSources: [
        ...(s.emailSources ?? []),
        {
          address: 'zara@quillfeather-labs.pt',
          source: 'adopted',
          at: NOW.toISOString(),
          fromMessageId: 'b'.repeat(24),
        },
      ],
    }));
    writeSeed(dir, withEmails({ 'zara-quillfeather': [] }));
    const r = await seedSpeakers(dir, repo);
    expect(r.addressesWithdrawn).toEqual(['zara-quillfeather zara@quillfeather-labs.pt']);
    const after = await repo.findByHandle('zara-quillfeather');
    expect(after?.emails).toEqual(['zara@quillfeather-labs.pt']);
    expect(after?.emailSources?.map((e) => e.source)).toEqual(['adopted']);
  });

  it('a seeded-only address the file no longer lists is removed; an entry with no emails field leaves them alone', async () => {
    const repo = new InMemorySpeakersRepository(FIXTURE_WRITES);
    const dir = corpus(withEmails({ 'zara-quillfeather': ['zara@quillfeather-labs.pt'] }));
    await seedSpeakers(dir, repo);
    writeSeed(dir, (s) => s); // no `emails` field at all: not a statement about addresses
    await seedSpeakers(dir, repo);
    expect((await repo.findByHandle('zara-quillfeather'))?.emails).toEqual([
      'zara@quillfeather-labs.pt',
    ]);
    writeSeed(dir, withEmails({ 'zara-quillfeather': [] }));
    await seedSpeakers(dir, repo);
    const zara = await repo.findByHandle('zara-quillfeather');
    expect(zara?.emails).toEqual([]);
    expect(zara?.emailSources).toEqual([]);
  });

  it('an address moved from one entry to another in one edit is a move, not a conflict', async () => {
    const repo = new InMemorySpeakersRepository(FIXTURE_WRITES);
    const dir = corpus(withEmails({ 'otto-brambleworth': ['typo@quillfeather-labs.pt'] }));
    await seedSpeakers(dir, repo);
    writeSeed(
      dir,
      withEmails({ 'zara-quillfeather': ['typo@quillfeather-labs.pt'], 'otto-brambleworth': [] }),
    );
    const r = await seedSpeakers(dir, repo);
    expect(r.conflicts).toEqual([]);
    expect((await repo.findByHandle('zara-quillfeather'))?.emails).toEqual([
      'typo@quillfeather-labs.pt',
    ]);
    expect((await repo.findByHandle('otto-brambleworth'))?.emails).toEqual([]);
  });

  it('adopt-address records adopted evidence, with the message, beside a seeded claim', async () => {
    const { h } = await adoptedWorld();
    const dir = corpus(withEmails({ 'zara-quillfeather': ['zara@quillfeather-labs.pt'] }));
    await seedSpeakers(dir, h.repos.speakers, { now: NOW });
    const zara = await h.repos.speakers.findByHandle('zara-quillfeather');
    if (!zara) throw new Error('no zara');
    const eventId = 'e'.repeat(24);
    await h.repos.speakers.updateWithRetry(zara._id, () => ({
      perEvent: [{ eventId, status: 'invited', updatedAt: NOW.toISOString() }],
    }));
    const { message } = await h.repos.inbound.insert(
      inboundInput({
        gmailId: 'z-1',
        from: { name: 'Zara Quillfeather', address: 'zara@quillfeather-labs.pt' },
      }),
    );
    const r = await h.service.link(message._id, zara._id, eventId, { adoptAddress: true });
    expect(r.adoptedAddress).toBeUndefined(); // she already had it: no new address
    const after = await h.repos.speakers.findById(zara._id);
    expect(after?.emails).toEqual(['zara@quillfeather-labs.pt']);
    expect(after?.emailSources).toEqual([
      { address: 'zara@quillfeather-labs.pt', source: 'seeded', at: NOW.toISOString() },
      expect.objectContaining({
        address: 'zara@quillfeather-labs.pt',
        source: 'adopted',
        fromMessageId: message._id,
      }),
    ]);
  });

  it('adopting an address seeded for someone else is refused, and the refusal says it is seeded', async () => {
    const { h, otto } = await adoptedWorld();
    const dir = corpus(withEmails({ 'zara-quillfeather': ['zara@quillfeather-labs.pt'] }));
    await seedSpeakers(dir, h.repos.speakers);
    const eventId = 'e'.repeat(24);
    await h.repos.speakers.updateWithRetry(otto._id, () => ({
      perEvent: [{ eventId, status: 'invited', updatedAt: NOW.toISOString() }],
    }));
    const { message } = await h.repos.inbound.insert(
      inboundInput({ gmailId: 'z-2', from: { address: 'zara@quillfeather-labs.pt' } }),
    );
    await expect(
      h.service.link(message._id, otto._id, eventId, { adoptAddress: true }),
    ).rejects.toThrow(/another speaker .*seeded.*not adopted/);
  });
});

describe('what the restriction cost: relink links mail from a seeded address', () => {
  it('a stored message from an address the organiser seeded links on relink, and its thread with it', async () => {
    const h = buildInboxHarness();
    const dir = corpus((s) => s);
    await seedSpeakers(dir, h.repos.speakers);
    const { message: first } = await h.repos.inbound.insert(
      inboundInput({
        gmailId: 'w-1',
        threadId: 'tw',
        from: { address: 'wendeline@teapot-analytics.pt' },
        receivedAt: '2026-11-01T10:00:00.000Z',
      }),
    );
    const { message: second } = await h.repos.inbound.insert(
      inboundInput({
        gmailId: 'w-2',
        threadId: 'tw',
        from: { address: 'assistant@teapot-analytics.pt' },
        receivedAt: '2026-11-02T10:00:00.000Z',
      }),
    );
    expect((await h.service.relink()).moved).toBe(0); // no speaker has an address: nothing links

    writeSeed(dir, withEmails({ 'wendeline-gooseberry': ['wendeline@teapot-analytics.pt'] }));
    await seedSpeakers(dir, h.repos.speakers);
    const r = await h.service.relink();
    expect(r).toMatchObject({ moved: 2, byAddress: 1, byThread: 1 });
    const wendeline = await h.repos.speakers.findByHandle('wendeline-gooseberry');
    expect((await h.repos.inbound.findById(first._id))?.linkedSpeakerId).toBe(wendeline?._id);
    expect((await h.repos.inbound.findById(second._id))?.linkedSpeakerId).toBe(wendeline?._id);
  });
});
