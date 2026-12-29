import { describe, expect, it } from 'vitest';
import { runGoldenCase } from '../../src/inbox/eval-case.js';
import {
  FACT_SOURCES,
  checkGolden,
  classifyGolden,
  loadGolden,
  senderFactsFromGolden,
  type GoldenFile,
} from '../../src/inbox/golden.js';
import { classify, type SenderFacts } from '../../src/inbox/rules.js';
import { triagePrompt } from '../../src/inbox/triage.js';
import type { StructuredCall } from '../../src/llm/structured.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SAMPLE = 'corpus/sample/inbox-golden';
const golden = (over: Partial<GoldenFile['sender']> = {}): GoldenFile => ({
  id: 'x',
  source: 'fictional',
  seededBy: 'hand',
  sender: {
    address: 'person1@example.invalid',
    isSpeaker: false,
    hasListUnsubscribe: false,
    hasCalendarPart: false,
    onDocumentShareList: false,
    onRelayList: false,
    ...over,
  },
  attachments: [{ filename: 'attachment-1.pdf', mimeType: 'application/pdf', sizeBytes: 10 }],
  body: 'Hello there.',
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

/** The property names an object has READ, recorded by a proxy. */
function recording<T extends object>(target: T): { proxy: T; reads: Set<string> } {
  const reads = new Set<string>();
  const proxy = new Proxy(target, {
    get(t, key, receiver) {
      if (typeof key === 'string') reads.add(key);
      return Reflect.get(t, key, receiver) as unknown;
    },
  });
  return { proxy, reads };
}

describe('drift: the eval cannot feed triage anything the golden file does not carry', () => {
  it('classify() reads only fields that the golden file supplies (FACT_SOURCES)', () => {
    const supplied = new Set(Object.keys(FACT_SOURCES));
    const readsAcross = new Set<string>();
    // Every rule path, so that every read happens at least once.
    for (const over of [
      {},
      { isSpeaker: true },
      { role: 'venue' as const },
      { hasCalendarPart: true },
      { hasListUnsubscribe: true },
      { onDocumentShareList: true },
      { role: 'platform' as const },
      { role: 'platform' as const, onRelayList: true },
    ]) {
      const facts = senderFactsFromGolden(golden(over));
      const { proxy, reads } = recording<SenderFacts>({ ...facts });
      classify(proxy, [], []);
      for (const r of reads) readsAcross.add(r);
    }
    expect([...readsAcross].filter((r) => !supplied.has(r))).toEqual([]);
    // and the table is not stale: everything it lists is a fact classify actually reads
    expect([...supplied].filter((s) => !readsAcross.has(s)).sort()).toEqual([]);
  });

  it('classify() and triagePrompt() take exactly the inputs the eval supplies: a new parameter fails here', () => {
    // (facts, documentShareSenders, relaySenders): the lists are carried as onDocumentShareList and onRelayList
    expect(classify.length).toBe(3);
    expect(triagePrompt.length).toBe(3); // (redactedBody, attachments, fixedIntent): body and attachments from the file, intent from classify
  });

  it('triagePrompt() reads only the attachment fields the golden file carries', () => {
    const g = golden();
    const first = g.attachments[0];
    if (!first) throw new Error('fixture');
    const { proxy, reads } = recording({ ...first });
    triagePrompt('body', [proxy]);
    const carried = new Set(Object.keys(g.attachments[0] ?? {}));
    expect([...reads].filter((r) => !carried.has(r))).toEqual([]);
  });

  it('the eval case is built from the golden file alone: a model call sees only its body, attachment kinds and the fixed intent', async () => {
    const prompts: string[] = [];
    const call = ((_schema: unknown, prompt: string) => {
      prompts.push(prompt);
      return Promise.resolve({
        value: {
          sentiment_decision: 'unclear',
          mentions: { dates: [], people: [], organisations: [] },
          materials: { abstract: false, bio: false, photo: false, slides: false },
          asks: [],
          needs_human: false,
          reason: '',
          confidence: 'high',
        },
        calls: [],
        model: { provider: 'ollama', model: 'stub' },
      });
    }) as unknown as StructuredCall;
    await runGoldenCase(golden({ isSpeaker: true }), call, 4000);
    await runGoldenCase(golden(), call, 4000);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('already known'); // classify fixed the intent from the file's facts
    expect(prompts[1]).not.toContain('already known');
    for (const p of prompts) {
      expect(p).toContain('Hello there.');
      expect(p).toContain('application/pdf');
      expect(p).not.toContain('person1@example.invalid'); // the sender is a classify input, not a prompt input
    }
    // a rule-decided message never reaches a model
    prompts.length = 0;
    const r = await runGoldenCase(golden({ hasListUnsubscribe: true }), call, 4000);
    expect(prompts).toEqual([]);
    expect(r).toMatchObject({ decidedBy: 'rule', output: { intent: 'newsletter_or_noise' } });
  });

  it('the production classify and the eval agree on the committed sample set', () => {
    for (const { golden: g } of loadGolden(SAMPLE)) {
      expect(classifyGolden(g)).toEqual(
        classify(
          senderFactsFromGolden(g),
          g.sender.onDocumentShareList ? [g.sender.address] : [],
          g.sender.onRelayList ? [g.sender.address] : [],
        ),
      );
    }
  });
});

describe('check-golden refuses files exported before the classify inputs existed', () => {
  it('says to re-export, and does not evaluate a partial input', () => {
    const dir = mkdtempSync(join(tmpdir(), 'golden-old-'));
    const { sender: _s, ...old } = golden();
    writeFileSync(join(dir, 'g001.json'), JSON.stringify(old));
    const c = checkGolden(dir);
    expect(c.ok).toBe(false);
    expect(c.problems.join('\n')).toMatch(/RE-EXPORT/);
    expect(c.problems.join('\n')).toMatch(/partial input/);
  });
  it('a file exported before the relay list is refused, with the command that fills it in', () => {
    const dir = mkdtempSync(join(tmpdir(), 'golden-norelay-'));
    const g = golden({ role: 'platform' });
    const { onRelayList: _r, ...sender } = g.sender;
    writeFileSync(join(dir, 'g001.json'), JSON.stringify({ ...g, sender }));
    const c = checkGolden(dir);
    expect(c.ok).toBe(false);
    expect(c.problems.join('\n')).toMatch(/relay sender list.*--refresh-sender/);
  });
  it('a platform relay in a golden file reaches the model, a platform notice does not', async () => {
    const prompts: string[] = [];
    const call = ((_schema: unknown, prompt: string) => {
      prompts.push(prompt);
      return Promise.reject(new Error('stop here'));
    }) as unknown as StructuredCall;
    const notice = await runGoldenCase(golden({ role: 'platform' }), call, 4000);
    expect(notice).toMatchObject({
      decidedBy: 'rule',
      output: { intent: 'platform_notification' },
    });
    expect(prompts).toEqual([]);
    await expect(
      runGoldenCase(golden({ role: 'platform', onRelayList: true }), call, 4000),
    ).rejects.toThrow('stop here');
    expect(prompts[0]).toContain('settled (platform_notification)');
  });
  it('the committed sample set is complete and passes', () => {
    expect(checkGolden(SAMPLE)).toMatchObject({ ok: true, files: 15 });
  });
});
