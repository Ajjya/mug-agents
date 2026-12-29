import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ignoredTmpDir } from '../support/ignored-tmp.js';
import {
  type ExportDeps,
  type GoldenFile,
  exportGolden,
  formatSenderRefresh,
  formatSenderStaleness,
  loadGolden,
  senderStaleness,
} from '../../src/inbox/golden.js';
import type { Triager } from '../../src/inbox/triage.js';
import { chatBody, samplingSent } from '../../src/llm/ollama.provider.js';
import { inboundInput } from '../support/inbox-fixtures.js';
import {
  FIXTURE_WRITES,
  InMemoryContactsRepository,
  InMemoryExcludedThreadsRepository,
  InMemoryInboundMessagesRepository,
  InMemoryOrganisationsRepository,
  InMemorySpeakersRepository,
} from '../support/in-memory.repositories.js';

async function world() {
  const deps = {
    inbound: new InMemoryInboundMessagesRepository(),
    speakers: new InMemorySpeakersRepository(FIXTURE_WRITES),
    organisations: new InMemoryOrganisationsRepository(FIXTURE_WRITES),
    contacts: new InMemoryContactsRepository(),
    excluded: new InMemoryExcludedThreadsRepository(),
    triager: { run: () => Promise.resolve({ ok: false }) } as unknown as Triager,
  } satisfies ExportDeps;
  await deps.inbound.insert(inboundInput());
  const outDir = ignoredTmpDir('golden-sender-');
  await exportGolden(deps, { outDir });
  const path = join(outDir, 'g001.json');
  // A human has corrected and verified one label.
  const file = read(path);
  file.expected.intent = { value: 'venue_reply', status: 'verified' };
  writeFileSync(path, JSON.stringify(file, null, 2));
  return { deps, outDir, path };
}

const read = (path: string): GoldenFile => JSON.parse(readFileSync(path, 'utf8')) as GoldenFile;

const giveVenueRole = (deps: Awaited<ReturnType<typeof world>>['deps']) =>
  deps.contacts.insert({
    address: 'wendeline@speakers.invalid',
    name: 'Wendeline Gooseberry',
    role: 'venue',
    source: 'added_by_human',
    addedBy: 'tester',
    addedAt: '2026-11-02T10:00:00.000Z',
  });

describe('a role assigned after export', () => {
  it('is warned about by file, with the old and new role', async () => {
    const { deps, outDir } = await world();
    expect((await senderStaleness(outDir, deps)).stale).toEqual([]);
    await giveVenueRole(deps);
    const s = await senderStaleness(outDir, deps);
    expect(s.stale).toEqual([{ name: 'g001.json', changes: ['role: none -> venue'] }]);
    expect(formatSenderStaleness(outDir, s).join('\n')).toMatch(/WARNING STALE.*[\s\S]*g001\.json/);
  });

  it('--refresh-sender rebuilds the sender block only: expected and body are untouched', async () => {
    const { deps, outDir, path } = await world();
    await giveVenueRole(deps);
    const before = read(path);
    const r = await exportGolden(deps, { outDir, refreshSender: true });
    const after = read(path);
    expect(after.sender).toEqual({ ...before.sender, role: 'venue' });
    expect({ ...after, sender: null }).toEqual({ ...before, sender: null });
    expect(r.senderRefreshed.map(formatSenderRefresh)).toEqual([
      'SENDER REFRESHED g001: role none -> venue',
    ]);
    expect(r.written).toEqual([]);
    expect((await senderStaleness(outDir, deps)).stale).toEqual([]);
  });

  it('writes no new file, and names a file no stored message matches', async () => {
    const { deps, outDir, path } = await world();
    await deps.inbound.insert(inboundInput({ gmailId: 'g-2', rfcMessageId: '<two@mail.invalid>' }));
    const orphan = { ...read(path), id: 'g009', sourceGmailId: 'gone' };
    writeFileSync(join(outDir, 'g009.json'), JSON.stringify(orphan));
    const r = await exportGolden(deps, { outDir, refreshSender: true });
    expect(loadGolden(outDir)).toHaveLength(2);
    expect(r.senderNotRefreshed).toEqual([
      { id: 'g009', reason: 'no stored message matches this file' },
    ]);
    expect((await senderStaleness(outDir, deps)).unchecked.map((u) => u.name)).toEqual([
      'g009.json',
    ]);
  });
});

describe('the relay sender list', () => {
  it('--refresh-sender fills in onRelayList on a file written before it, labels untouched', async () => {
    const { deps, outDir, path } = await world();
    const { onRelayList: _r, ...sender } = read(path).sender;
    writeFileSync(path, JSON.stringify({ ...read(path), sender }, null, 2));
    expect(loadGolden(outDir)).toEqual([]); // refused until it is filled in
    const r = await exportGolden(
      { ...deps, relaySenders: ['wendeline@speakers.invalid'] },
      { outDir, refreshSender: true },
    );
    expect(r.senderRefreshed.map(formatSenderRefresh)).toEqual([
      'SENDER REFRESHED g001: role none -> none; onRelayList: none -> true',
    ]);
    expect(read(path).sender.onRelayList).toBe(true);
    expect(read(path).expected.intent).toEqual({ value: 'venue_reply', status: 'verified' });
  });

  it('a sender added to the list after export is warned about', async () => {
    const { deps, outDir } = await world();
    const s = await senderStaleness(outDir, {
      ...deps,
      relaySenders: ['wendeline@speakers.invalid'],
    });
    expect(s.stale).toEqual([{ name: 'g001.json', changes: ['onRelayList: false -> true'] }]);
  });
});

describe('sampling parameters', () => {
  it('the request carries temperature and no top_p, top_k or seed', () => {
    expect(Object.keys(chatBody({ model: 'm', temperature: 0, prompt: 'p' }))).toEqual([
      'model',
      'temperature',
      'messages',
    ]);
    expect(samplingSent()).toBe('temperature 0, top_p not sent, top_k not sent, seed not sent');
  });
});
