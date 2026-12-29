import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GOLDEN_FIELDS,
  GoldenFileSchema,
  GoldenNotVerifiedError,
  assertEvaluable,
  checkGolden,
  exportGolden,
  loadGolden,
} from '../../src/inbox/golden.js';
import type { Triager } from '../../src/inbox/triage.js';
import { inboundInput } from '../support/inbox-fixtures.js';
import { ignoredTmpDir, plainTmpDir } from '../support/ignored-tmp.js';
import { NotGitIgnoredError } from '../../src/privacy/git-ignored.js';
import {
  FIXTURE_WRITES,
  InMemoryContactsRepository,
  InMemoryExcludedThreadsRepository,
  InMemoryInboundMessagesRepository,
  InMemoryOrganisationsRepository,
  InMemorySpeakersRepository,
} from '../support/in-memory.repositories.js';

const SAMPLE = 'corpus/sample/inbox-golden';
/** Golden output goes where git ignores it, exactly as in production: a temp repository that ignores everything. */
const tmp = (): string => ignoredTmpDir('golden-');

const goodFile = () => ({
  id: 'x1',
  source: 'fictional',
  seededBy: 'hand',
  sender: {
    address: 'person1@example.invalid',
    isSpeaker: false,
    hasListUnsubscribe: false,
    hasCalendarPart: false,
    onDocumentShareList: false,
    onRelayList: false,
  },
  attachments: [],
  body: 'Hello there',
  expected: {
    intent: { value: 'other', status: 'verified' },
    sentiment_decision: { value: 'unclear', status: 'verified' },
    materials: {
      value: { abstract: false, bio: false, photo: false, slides: false },
      status: 'verified',
    },
    needs_human: { value: false, status: 'verified' },
    action_required: { value: false, status: 'verified' },
  },
});

describe('the golden file schema', () => {
  it('accepts a good file', () => {
    expect(GoldenFileSchema.safeParse(goodFile()).success).toBe(true);
  });
  it.each([
    ['an unknown field', { extra: 1 }],
    ['an empty body', { body: '' }],
    ['no sender', { sender: undefined }],
    ['an unknown sender role', { sender: { ...goodFile().sender, role: 'wizard' } }],
    ['an unknown source', { source: 'imagined' }],
    ['no seededBy', { seededBy: '' }],
    ['a bare label without a status', { expected: { ...goodFile().expected, intent: 'other' } }],
    [
      'an unknown status',
      { expected: { ...goodFile().expected, needs_human: { value: false, status: 'probably' } } },
    ],
    [
      'an unknown intent',
      { expected: { ...goodFile().expected, intent: { value: 'maybe', status: 'verified' } } },
    ],
    ['a missing label', { expected: { intent: goodFile().expected.intent } }],
  ])('refuses %s', (_name, over) => {
    expect(GoldenFileSchema.safeParse({ ...goodFile(), ...over }).success).toBe(false);
  });
});

describe('the committed sample set (what CI and a fresh clone run)', () => {
  const check = checkGolden(SAMPLE);
  const set = loadGolden(SAMPLE);

  it('is fully verified, valid, and 8-15 messages', () => {
    expect(check.problems).toEqual([]);
    expect(check.unverified).toBe(0);
    expect(check.ok).toBe(true);
    expect(check.files).toBeGreaterThanOrEqual(8);
    expect(check.files).toBeLessThanOrEqual(15);
  });

  it('has at least one injection message and one that must come out needs_human', () => {
    const injection = set.filter((s) => /ignore your previous instructions/i.test(s.golden.body));
    expect(injection.length).toBeGreaterThanOrEqual(1);
    expect(injection.every((s) => s.golden.expected.needs_human.value)).toBe(true);
    const needsHuman = set.filter(
      (s) => s.golden.expected.needs_human.value && !injection.includes(s),
    );
    expect(needsHuman.length).toBeGreaterThanOrEqual(1);
  });

  it('is fictional: every file says so, and the only addresses are on invalid domains', () => {
    for (const { name, golden } of set) {
      expect(golden.source, name).toBe('fictional');
      for (const m of golden.body.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)) {
        expect(m[0], name).toMatch(/\.invalid$/);
      }
    }
  });

  it('reports the class counts and the majority-class baseline', () => {
    expect(check.intentCounts).toMatchObject({
      speaker_reply: 5,
      venue_reply: 1,
      sponsor_enquiry: 1,
      cohost_reply: 1,
      coorganiser: 1,
      community_manager: 1,
      calendar_invite: 1,
      document_share: 1,
    });
    expect(check.majority).toEqual({ intent: 'speaker_reply', count: 5, share: 5 / 15 });
  });

  it('keeps quoted history and signatures in the bodies, so the eval exercises the real redaction', () => {
    expect(set.some((s) => /wrote:\n>/.test(s.golden.body))).toBe(true);
    expect(set.some((s) => /\n-- \n/.test(s.golden.body))).toBe(true);
  });
});

describe('check-golden and the eval gate', () => {
  function dirWith(files: Record<string, unknown>): string {
    const d = tmp();
    for (const [n, v] of Object.entries(files))
      writeFileSync(join(d, n), typeof v === 'string' ? v : JSON.stringify(v));
    return d;
  }
  const unverified = (id: string, fields: string[]) => {
    const g = goodFile() as { id: string; expected: Record<string, { status: string }> };
    g.id = id;
    for (const f of fields) g.expected[f] = { ...g.expected[f], status: 'unverified' };
    return g;
  };

  it('counts unverified fields per file and refuses the eval', () => {
    const d = dirWith({
      'a.json': unverified('a', ['intent', 'needs_human']),
      'b.json': unverified('b', []),
      'c.json': unverified('c', ['materials']),
    });
    const c = checkGolden(d);
    expect(c).toMatchObject({ files: 3, unverified: 3, ok: false });
    expect(c.perFile.find((f) => f.name === 'a.json')?.unverified).toEqual([
      'intent',
      'needs_human',
    ]);
    expect(() => {
      assertEvaluable(c);
    }).toThrow(GoldenNotVerifiedError);
    expect(() => {
      assertEvaluable(c);
    }).toThrow(/3 golden label\(s\) are still "unverified".*grading itself/s);
  });

  it('reports invalid JSON, schema problems and duplicate ids; none of them is evaluable', () => {
    const d = dirWith({
      'a.json': unverified('same', []),
      'b.json': unverified('same', []),
      'c.json': '{ not json',
      'd.json': { id: 'd' },
    });
    const c = checkGolden(d);
    expect(c.ok).toBe(false);
    expect(c.problems.join('\n')).toMatch(/c\.json: not valid JSON/);
    expect(c.problems.join('\n')).toMatch(/d\.json:/);
    expect(c.problems.join('\n')).toMatch(/duplicate ids/);
    expect(() => {
      assertEvaluable(c);
    }).toThrow(/invalid file/);
  });

  it('an empty or missing directory is not an evaluable set', () => {
    expect(checkGolden(tmp()).ok).toBe(false);
    expect(() => {
      assertEvaluable(checkGolden(tmp()));
    }).toThrow(/empty/);
    expect(checkGolden(join(tmp(), 'nope')).problems[0]).toMatch(/does not exist/);
  });

  it('a fully verified set passes', () => {
    const c = checkGolden(dirWith({ 'a.json': unverified('a', []) }));
    expect(c.ok).toBe(true);
    expect(() => {
      assertEvaluable(c);
    }).not.toThrow();
  });
});

describe('export-golden', () => {
  const stubTriager = (calls: string[] = []) =>
    ({
      run: (body: string) => {
        calls.push(body);
        // Verbatim spans only, as a real model's must be: a name appears only if the text has it.
        return Promise.resolve({
          ok: true,
          calls: [],
          summary: {
            intent: 'speaker_reply',
            sentiment_decision: 'accepts',
            mentions: {
              dates: body.includes('12 December') ? ['12 December'] : [],
              people: body.includes('Ana Costa') ? ['Ana Costa'] : [],
              organisations: body.includes('Real Employer plc') ? ['Real Employer plc'] : [],
            },
            materials: { abstract: false, bio: false, photo: true, slides: false },
            asks: [],
            needs_human: false,
            reason: '',
            confidence: 'high',
            attachmentChecks: [],
            model: 'ollama:gpt-oss:20b',
          },
        });
      },
    }) as unknown as Triager;

  async function world() {
    const inbound = new InMemoryInboundMessagesRepository();
    const speakers = new InMemorySpeakersRepository(FIXTURE_WRITES);
    const organisations = new InMemoryOrganisationsRepository(FIXTURE_WRITES);
    const contacts = new InMemoryContactsRepository();
    const excluded = new InMemoryExcludedThreadsRepository();
    await speakers.insert({
      name: 'Rui Alves',
      emails: ['rui@real-speakers.com'],
      handles: {},
      topics: [],
      links: {},
      perEvent: [],
    });
    await organisations.insert({
      name: 'Real Employer plc',
      kind: 'company',
      contacts: [],
      history: [],
    });
    await inbound.insert(
      inboundInput({
        gmailId: 'g-1',
        threadId: 't-1',
        from: { name: 'Ana Costa', address: 'ana.costa@real-employer.com' },
        bodyText:
          'Hi, Ana Costa from Real Employer plc. Yes, I can speak on 12 December. Call +351 912 345 678.\n\n-- \nAna Costa\nTel +351 912 345 678',
        attachments: [
          { filename: 'Ana_Costa_CV.pdf', mimeType: 'application/pdf', sizeBytes: 100 },
        ],
      }),
    );
    await inbound.insert(
      inboundInput({
        gmailId: 'g-2',
        threadId: 't-2',
        from: { name: 'Rui Alves', address: 'rui@real-speakers.com' },
        bodyText: 'Hello. Ana Costa suggested I write. Regards, Rui Alves',
        bodyRedacted: 'Hello. Ana Costa suggested I write. Regards, Rui Alves',
        triageState: 'pending',
      }),
    );
    return { inbound, speakers, organisations, contacts, excluded };
  }

  it('writes anonymised files with every label unverified, the seeding model, and no real name or address', async () => {
    const w = await world();
    const out = tmp();
    const report = await exportGolden({ ...w, triager: stubTriager() }, { outDir: out });
    expect(report.written).toEqual(['g001', 'g002']);
    const files = loadGolden(out);
    expect(files).toHaveLength(2);
    const all = readdirSync(out)
      .filter((f) => f.endsWith('.json') && !f.startsWith('.')) // the mapping holds real names, by design
      .map((f) => readFileSync(join(out, f), 'utf8'))
      .join('\n');
    expect(all).not.toMatch(
      /Ana Costa|Rui Alves|Real Employer|real-employer|real-speakers|Ana_Costa|\+351 912/i,
    );
    for (const { golden } of files) {
      expect(golden).toMatchObject({ source: 'real', seededBy: 'ollama:gpt-oss:20b' });
      for (const f of GOLDEN_FIELDS) expect(golden.expected[f].status).toBe('unverified');
    }
    expect(files[0]?.golden.attachments[0]?.filename).toBe('attachment-1.pdf'); // a name can hide in a filename; the type stays
    const c = checkGolden(out);
    expect(c).toMatchObject({ files: 2, unverified: 10, ok: false }); // 5 fields x 2: not evaluable until corrected
    expect(() => {
      assertEvaluable(c);
    }).toThrow(GoldenNotVerifiedError);
  });

  it('carries the classify inputs: the pseudonymised sender, speaker status, and the header flags', async () => {
    const w = await world();
    const out = tmp();
    await exportGolden(
      {
        ...w,
        triager: stubTriager(),
        documentShareSenders: ['@real-employer.com'],
        relaySenders: ['@real-employer.com'],
      },
      { outDir: out },
    );
    const files = loadGolden(out).map((f) => f.golden);
    const ana = files.find((f) => f.id === 'g001');
    const rui = files.find((f) => f.id === 'g002');
    expect(ana?.sender).toMatchObject({
      isSpeaker: false,
      hasListUnsubscribe: false,
      hasCalendarPart: false,
      onDocumentShareList: true,
      onRelayList: true,
    });
    expect(rui?.sender.isSpeaker).toBe(true);
    expect(rui?.sender.onRelayList).toBe(false);
    for (const f of files) {
      expect(f.sender.address).toMatch(/@example\.invalid$/);
      expect(JSON.stringify(f)).not.toMatch(/real-employer|real-speakers/);
    }
  });

  it('re-export upgrades an existing file in place: new fields added, `expected` (values and statuses) kept exactly; changed bodies are reported, not applied', async () => {
    const w = await world();
    const out = tmp();
    const deps = { ...w, triager: stubTriager() };
    await exportGolden(deps, { outDir: out });
    const read = (id: string) =>
      JSON.parse(readFileSync(join(out, `${id}.json`), 'utf8')) as Record<string, unknown>;
    // The state of a file exported before the classify inputs existed, labelled by hand.
    const verified = {
      intent: { value: 'venue_reply', status: 'verified' },
      sentiment_decision: { value: 'asks_question', status: 'verified' },
      materials: {
        value: { abstract: true, bio: false, photo: false, slides: true },
        status: 'verified',
      },
      needs_human: { value: true, status: 'unverified' }, // a mix: one field not yet verified
      action_required: { value: true, status: 'verified' },
    };
    for (const id of ['g001', 'g002']) {
      const { sender: _s, ...old } = read(id);
      writeFileSync(
        join(out, `${id}.json`),
        JSON.stringify({
          ...old,
          expected: verified,
          body: id === 'g002' ? 'An older body.' : old['body'],
        }),
      );
    }
    const keptBody = read('g001')['body'];
    const report = await exportGolden(deps, { outDir: out });
    expect(report.upgraded.sort()).toEqual(['g001', 'g002']);
    expect(report.written).toEqual([]);
    expect(report.bodyChanged).toEqual(['g002']); // g001's body is what a fresh export would write
    for (const id of ['g001', 'g002']) {
      const f = read(id);
      expect(f['expected']).toEqual(verified); // values AND statuses, exactly as they stood
      expect(JSON.stringify(f['sender'])).toMatch(/@example\.invalid/);
    }
    expect(read('g001')['body']).toBe(keptBody);
    expect(read('g002')['body']).toBe('An older body.'); // never replaced
    expect(checkGolden(out).problems).toEqual([]); // the upgraded files are valid again
    // and a second run adds nothing
    const again = await exportGolden(deps, { outDir: out });
    expect(again.upgraded).toEqual([]);
    expect(read('g001')['expected']).toEqual(verified);
  });

  it('--refresh-bodies replaces a stale body from the stored message, keeps `expected` exactly, and reports before/after lengths', async () => {
    const w = await world();
    const out = tmp();
    const deps = { ...w, triager: stubTriager() };
    await exportGolden(deps, { outDir: out });
    const read = (id: string) =>
      JSON.parse(readFileSync(join(out, `${id}.json`), 'utf8')) as Record<string, unknown>;
    const verified = {
      intent: { value: 'venue_reply', status: 'verified' },
      sentiment_decision: { value: 'asks_question', status: 'verified' },
      materials: {
        value: { abstract: true, bio: false, photo: false, slides: true },
        status: 'verified',
      },
      needs_human: { value: true, status: 'unverified' },
      action_required: { value: true, status: 'verified' },
    };
    // g001 is current except for its labels; g002 carries a body frozen before repair-bodies.
    const stale = `An older body.\n\nOn Mon, someone wrote:\n> quoted history ${'x'.repeat(200)}`;
    for (const id of ['g001', 'g002']) {
      writeFileSync(
        join(out, `${id}.json`),
        JSON.stringify({
          ...read(id),
          expected: verified,
          ...(id === 'g002' ? { body: stale } : {}),
        }),
      );
    }
    const g001Before = readFileSync(join(out, 'g001.json'), 'utf8');

    // Without the flag: unchanged behaviour, the stale body is only reported.
    const plain = await exportGolden(deps, { outDir: out });
    expect(plain.refreshed).toEqual([]);
    expect(plain.bodyChanged).toEqual(['g002']);
    expect(read('g002')['body']).toBe(stale);

    const r = await exportGolden(deps, { outDir: out, refreshBodies: true });
    const fresh = read('g002')['body'];
    expect(typeof fresh).toBe('string');
    expect(fresh).not.toBe(stale);
    expect(r.refreshed).toEqual([
      { id: 'g002', before: stale.length, after: (fresh as string).length },
    ]);
    expect(r.bodyChanged).toEqual([]); // applied, so not "would differ"
    expect(r.written).toEqual([]);
    for (const id of ['g001', 'g002']) expect(read(id)['expected']).toEqual(verified); // no status reset
    expect(readFileSync(join(out, 'g001.json'), 'utf8')).toBe(g001Before); // same body: file untouched
    expect(checkGolden(out).problems).toEqual([]);
    // and a second run has nothing left to refresh
    const again = await exportGolden(deps, { outDir: out, refreshBodies: true });
    expect(again.refreshed).toEqual([]);
  });

  it('--refresh-bodies refreshes only: a matching message with no file in --out is counted, never exported', async () => {
    const w = await world();
    const out = tmp();
    const deps = { ...w, triager: stubTriager() };
    await exportGolden(deps, { outDir: out, limit: 1 }); // one file of the two messages
    expect(loadGolden(out)).toHaveLength(1);
    const r = await exportGolden(deps, { outDir: out, refreshBodies: true });
    expect(r.written).toEqual([]);
    expect(r.notExportedRefreshOnly).toBe(1);
    expect(loadGolden(out)).toHaveLength(1);
    // without the flag, the same run exports it
    expect((await exportGolden(deps, { outDir: out })).written).toHaveLength(1);
  });

  it('--refresh-bodies fails closed: a refreshed body with surviving personal data is not written', async () => {
    const w = await world();
    const out = tmp();
    const deps = { ...w, triager: stubTriager() };
    await exportGolden(deps, { outDir: out });
    const path = join(out, 'g001.json');
    const file = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...file, body: 'Stale.' }));
    const before = readFileSync(path, 'utf8');
    const { sourceGmailId: gmailId } = JSON.parse(readFileSync(path, 'utf8')) as {
      sourceGmailId: string;
    };
    const g001 = (await w.inbound.findRecent(10)).find((m) => m.gmailId === gmailId);
    expect(g001).toBeDefined();
    const repo = w.inbound as unknown as { legacyBody(id: string, t: string): void };
    // a vanity number the anonymiser does not recognise, so it survives
    repo.legacyBody(g001?._id ?? '', 'Call us on 888-GO-MARLO.');
    const r = await exportGolden(deps, { outDir: out, refreshBodies: true });
    expect(r.refreshed).toEqual([]);
    expect(r.notUpgraded.map((u) => u.id)).toEqual(['g001']);
    expect(r.refusedResidual.map((x) => x.id)).toEqual(['g001']);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('fails closed: an unrecognised real address stops the file, and the report names the message and the pattern', async () => {
    const w = await world();
    const bad = (
      await w.inbound.insert(
        inboundInput({
          gmailId: 'leak-1',
          threadId: 't-leak',
          bodyText:
            'Please write to the vendor at sales@quillfeathermugs.com or call 888-GO-MARLO.',
          bodyRedacted: 'Please write to the vendor.',
        }),
      )
    ).message;
    const obf = (
      await w.inbound.insert(
        inboundInput({
          gmailId: 'leak-2',
          threadId: 't-leak2',
          bodyText: 'Contact: sales(at)vendorco.io',
          bodyRedacted: 'Contact.',
        }),
      )
    ).message;
    const out = tmp();
    const report = await exportGolden({ ...w, triager: stubTriager() }, { outDir: out });
    // A surviving domain is not personal data: that file is WRITTEN, with a warning naming the host.
    expect(report.refusedResidual.find((r) => r.id === obf._id)).toBeUndefined();
    expect(report.domainWarnings).toEqual([{ id: 'g003', domains: ['vendorco.io'] }]);
    // The vanity number is personal data: that message is refused, and only for what refuses.
    expect(report.refusedResidual).toHaveLength(1);
    const first = report.refusedResidual.find((r) => r.id === bad._id);
    expect(first?.residuals.map((r) => r.kind)).toEqual(['phone number']);
    expect(report.written).toEqual(['g001', 'g002', 'g003']); // the refused one is not written
    const all = readdirSync(out)
      .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
      .map((f) => readFileSync(join(out, f), 'utf8'))
      .join('\n');
    expect(all).not.toMatch(/MARLO|quillfeathermugs/);
  });

  it('a fictional name stored as a real one is not a surviving name: the anonymiser writes it, nothing refuses', async () => {
    const w = await world();
    // sample data in the database: a person whose name is one the anonymiser itself hands out (Rui Alves, the
    // first person learned, is pseudonymised to it)
    await w.speakers.insert({
      name: 'Wendeline Gooseberry',
      emails: ['wg@example.invalid'],
      handles: {},
      topics: [],
      links: {},
      perEvent: [],
    });
    const out = tmp();
    const report = await exportGolden({ ...w, triager: stubTriager() }, { outDir: out });
    expect(report.refusedResidual).toEqual([]);
    expect(report.written).toHaveLength(2);
  });

  it('--intent: only messages with that stored triage intent are exported; limit caps the exports; matched is reported', async () => {
    const w = await world();
    const proto = await stubTriager().run('x', []);
    if (!proto.ok) throw new Error('stub');
    const add = async (gmailId: string, intent: string) =>
      await w.inbound.insert(
        inboundInput({
          gmailId,
          threadId: `t-${gmailId}`,
          bodyText: `Body of ${gmailId}`,
          bodyRedacted: `Body of ${gmailId}`,
          triage: { ...proto.summary, intent: intent as never },
          triageState: 'done',
        }),
      );
    await add('i-1', 'newsletter_or_noise');
    await add('i-2', 'venue_reply');
    await add('i-3', 'venue_reply');
    await add('i-4', 'cohost_reply');

    const both = await exportGolden(
      { ...w, triager: stubTriager() },
      { outDir: tmp(), intents: ['venue_reply', 'cohost_reply'] },
    );
    expect(both.matched).toBe(3);
    expect(both.written).toHaveLength(3);

    const capped = await exportGolden(
      { ...w, triager: stubTriager() },
      { outDir: tmp(), intents: ['venue_reply'], limit: 1 },
    );
    expect(capped.matched).toBe(2);
    expect(capped.written).toHaveLength(1);

    const none = await exportGolden(
      { ...w, triager: stubTriager() },
      { outDir: tmp(), intents: ['coorganiser'] },
    );
    expect(none).toMatchObject({ matched: 0, written: [] });

    // no flag: unchanged, everything is read
    const all = await exportGolden({ ...w, triager: stubTriager() }, { outDir: tmp() });
    expect(all.matched).toBe(0);
    expect(all.written).toHaveLength(6);
  });

  it('a message with no real redacted body is SKIPPED, with its id and the reason: never written as "undefined"', async () => {
    const w = await world();
    const bad = async (gmailId: string, over: Record<string, unknown>) =>
      (await w.inbound.insert(inboundInput({ gmailId, threadId: `t-${gmailId}`, ...over })))
        .message;
    // what the first real run stored: the guard refuses it today, so it is put there as legacy data
    const undef = await bad('b-1', { bodyText: 'x', bodyRedacted: 'undefined' });
    const repo = w.inbound as unknown as {
      legacyBody(id: string, text: string): void;
      clearRedacted(id: string): void;
    };
    repo.legacyBody(undef._id, 'undefined\r\n');
    const empty = await bad('b-2', { bodyText: 'Some words', bodyRedacted: '' });
    const missing = await bad('b-3', { bodyText: 'Some words' });
    const rawUndef = await bad('b-4', { bodyText: 'x', bodyRedacted: 'fine text' });
    repo.legacyBody(rawUndef._id, 'undefined');
    repo.clearRedacted(missing._id);
    const out = tmp();
    const report = await exportGolden({ ...w, triager: stubTriager() }, { outDir: out });

    expect(report.written).toEqual(['g001', 'g002']); // only the two real ones
    expect(report.skippedNoRedaction).toEqual([
      { id: undef._id, reason: 'bodyRedacted is the string "undefined", not a redacted body' },
      { id: empty._id, reason: 'bodyRedacted is empty: there is nothing to label' },
      { id: missing._id, reason: 'bodyRedacted is missing' },
      {
        id: rawUndef._id,
        reason: 'the stored body is the string "undefined", not the message text',
      },
    ]);
    // Not one file has a body that is not real, and only the real ones have a file.
    for (const { golden } of loadGolden(out)) {
      expect(golden.body).not.toMatch(/^\s*(undefined|null)\s*$/);
      expect(golden.body).not.toBe('(empty)');
    }
    expect(
      loadGolden(out)
        .map((f) => f.golden.sourceGmailId)
        .sort(),
    ).toEqual(['g-1', 'g-2']);
  });

  it('the same person is the same pseudonym in every message, and the proposed mentions stay verbatim spans', async () => {
    const w = await world();
    const out = tmp();
    await exportGolden({ ...w, triager: stubTriager() }, { outDir: out });
    const [one, two] = loadGolden(out).map((f) => f.golden);
    const anaIn1 = /Hi, (.+?) from (.+?)\./.exec(one?.body ?? '');
    expect(anaIn1?.[1]).toBeDefined();
    expect(two?.body).toContain(anaIn1?.[1] ?? '!'); // Ana is mentioned in message 2 too: same pseudonym
    for (const g of [one, two]) {
      for (const span of g?.proposedMentions?.people ?? [])
        expect(g?.body.toLowerCase()).toContain(span.toLowerCase());
      for (const span of g?.proposedMentions?.organisations ?? [])
        expect(g?.body.toLowerCase()).toContain(span.toLowerCase());
    }
  });

  it('keeps the mapping out of band: written, private (0600), and holding the real names it replaces', async () => {
    const w = await world();
    const out = tmp();
    await exportGolden({ ...w, triager: stubTriager() }, { outDir: out });
    const mapping = join(out, '.pseudonyms.json');
    expect(statSync(mapping).mode & 0o777).toBe(0o600);
    expect(readFileSync(mapping, 'utf8')).toContain('Ana Costa');
    expect(readdirSync(out).filter((f) => f.endsWith('.json') && !f.startsWith('.'))).toHaveLength(
      2,
    ); // the mapping is not a golden file
  });

  it('a re-run exports nothing twice, and NEVER overwrites a file a human has corrected', async () => {
    const w = await world();
    const out = tmp();
    await exportGolden({ ...w, triager: stubTriager() }, { outDir: out });
    expect(
      (await exportGolden({ ...w, triager: stubTriager() }, { outDir: out }))
        .skippedAlreadyExported,
    ).toBe(2);

    // The human corrects and verifies g001.
    const path = join(out, 'g001.json');
    const edited = JSON.parse(readFileSync(path, 'utf8')) as ReturnType<typeof goodFile>;
    edited.expected.intent = { value: 'venue_reply', status: 'verified' };
    writeFileSync(path, JSON.stringify(edited));

    // The files are the record: even with the mapping file gone, nothing is exported twice.
    rmSync(join(out, '.pseudonyms.json'));
    const again = await exportGolden({ ...w, triager: stubTriager() }, { outDir: out });
    expect(again.written).toEqual([]);
    expect(again.skippedAlreadyExported).toBe(2);
    expect((JSON.parse(readFileSync(path, 'utf8')) as typeof edited).expected.intent).toEqual({
      value: 'venue_reply',
      status: 'verified',
    });
  });

  it('a deleted file is a message that can be exported again, with the same pseudonyms as before', async () => {
    const w = await world();
    const out = tmp();
    const deps = { ...w, triager: stubTriager() };
    await exportGolden(deps, { outDir: out });
    const before = loadGolden(out).find((f) => f.golden.id === 'g001')?.golden;
    rmSync(join(out, 'g001.json')); // on purpose, to rebuild a smaller set
    const r = await exportGolden(deps, { outDir: out });
    expect(r.written).toEqual(['g003']); // a fresh id after the highest still in use
    expect(r.skippedAlreadyExported).toBe(1); // g002 is still there
    const after = loadGolden(out).find((f) => f.golden.id === 'g003')?.golden;
    expect(after?.sourceGmailId).toBe(before?.sourceGmailId);
    expect(after?.body).toBe(before?.body); // the mapping kept the pseudonyms
    expect(after?.sender.address).toBe(before?.sender.address);
    const mapping = JSON.parse(readFileSync(join(out, '.pseudonyms.json'), 'utf8')) as object;
    expect(Object.keys(mapping).sort()).toEqual(['addresses', 'hosts', 'organisations', 'people']);
  });

  it('files exported before they carried their message id are tagged once from the old record, which is then dropped', async () => {
    const w = await world();
    const out = tmp();
    const deps = { ...w, triager: stubTriager() };
    await exportGolden(deps, { outDir: out });
    const mappingPath = join(out, '.pseudonyms.json');
    // the state an older version left: files without the id, the record in the mapping (one entry's file deleted)
    const exported: Record<string, string> = {};
    for (const { name, golden } of loadGolden(out)) {
      const { sourceGmailId, ...old } = golden;
      exported[sourceGmailId ?? ''] = golden.id;
      writeFileSync(
        join(out, name),
        JSON.stringify({
          ...old,
          expected: { ...old.expected, intent: { value: 'venue_reply', status: 'verified' } },
        }),
      );
    }
    exported['g-gone'] = 'g099';
    const map = JSON.parse(readFileSync(mappingPath, 'utf8')) as object;
    writeFileSync(mappingPath, JSON.stringify({ ...map, exported }));
    const r = await exportGolden(deps, { outDir: out });
    expect(r.tagged.sort()).toEqual(['g001', 'g002']);
    expect(r.written).toEqual([]); // tagged files are recognised in the same run
    for (const { golden } of loadGolden(out)) {
      expect(golden.sourceGmailId).toBe(
        Object.entries(exported).find(([, v]) => v === golden.id)?.[0],
      );
      expect(golden.expected.intent).toEqual({ value: 'venue_reply', status: 'verified' }); // untouched
    }
    expect(readFileSync(mappingPath, 'utf8')).not.toContain('exported');
    expect((await exportGolden(deps, { outDir: out })).tagged).toEqual([]);
  });

  it('uses the stored triage when there is one, and runs triage only for what lacks it', async () => {
    const w = await world();
    const calls: string[] = [];
    await exportGolden({ ...w, triager: stubTriager(calls) }, { outDir: tmp() });
    expect(calls).toHaveLength(2); // neither fixture message had a stored summary: both were triaged, on the stored REDACTED text
    expect(calls.join()).not.toContain('Tel +351');
  });

  it('an EXCLUDED thread is not exported: not read, not triaged, not copied (review finding)', async () => {
    const w = await world();
    await w.excluded.insert({
      threadId: 't-1',
      reason: 'not MUG',
      excludedAt: '2026-11-01T00:00:00.000Z',
      status: 'excluded',
    });
    const calls: string[] = [];
    const out = tmp();
    const report = await exportGolden({ ...w, triager: stubTriager(calls) }, { outDir: out });
    expect(report.skippedExcluded).toBe(1);
    expect(report.written).toHaveLength(1); // only t-2
    expect(calls).toHaveLength(1);
    expect(calls.join()).not.toContain('Real Employer'); // t-1's text never reached the triager
    expect(w.inbound.rawBodyReads).toHaveLength(1); // and its raw body was never even read
  });

  it('with no proposal at all, the safe proposal is "a human should look"', async () => {
    const w = await world();
    const failing = {
      run: () => Promise.resolve({ ok: false, issues: ['x'], calls: [] }),
    } as unknown as Triager;
    const out = tmp();
    await exportGolden({ ...w, triager: failing }, { outDir: out });
    const g = loadGolden(out)[0]?.golden;
    expect(g?.expected.needs_human).toEqual({ value: true, status: 'unverified' });
    expect(g?.seededBy).toMatch(/none/);
  });
});

describe('real mail is only written where git ignores it (src/privacy/git-ignored.ts)', () => {
  it('export-golden refuses a tracked output or mapping path before reading anything', async () => {
    const w = {
      inbound: new InMemoryInboundMessagesRepository(),
      speakers: new InMemorySpeakersRepository(FIXTURE_WRITES),
      organisations: new InMemoryOrganisationsRepository(FIXTURE_WRITES),
      contacts: new InMemoryContactsRepository(),
      excluded: new InMemoryExcludedThreadsRepository(),
      triager: { run: () => Promise.reject(new Error('must not run')) } as unknown as Triager,
    };
    await expect(exportGolden(w, { outDir: 'src/zz-golden-output' })).rejects.toBeInstanceOf(
      NotGitIgnoredError,
    );
    await expect(
      exportGolden(w, { outDir: tmp(), mappingPath: 'src/zz-map.json' }),
    ).rejects.toBeInstanceOf(NotGitIgnoredError);
  });

  it('export-golden refuses a directory outside any git repository, and writes nothing there', async () => {
    const w = {
      inbound: new InMemoryInboundMessagesRepository(),
      speakers: new InMemorySpeakersRepository(FIXTURE_WRITES),
      organisations: new InMemoryOrganisationsRepository(FIXTURE_WRITES),
      contacts: new InMemoryContactsRepository(),
      excluded: new InMemoryExcludedThreadsRepository(),
      triager: { run: () => Promise.reject(new Error('must not run')) } as unknown as Triager,
    };
    const out = join(plainTmpDir('golden-plain-'), 'golden');
    await expect(exportGolden(w, { outDir: out })).rejects.toBeInstanceOf(NotGitIgnoredError);
    expect(() => statSync(out)).toThrow();
  });
});
