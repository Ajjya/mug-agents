import { describe, expect, it } from 'vitest';
import { loadGolden } from '../../src/inbox/golden.js';
import {
  type CaseResult,
  baselines,
  movedMessages,
  renderReport,
  representativeRun,
  scoreModel,
  spreadOf,
} from '../../src/inbox/triage.metrics.js';
import type { TriageOutput } from '../../src/inbox/triage.schema.js';

const NO = { abstract: false, bio: false, photo: false, slides: false };
const v = <T>(value: T) => ({ value, status: 'verified' as const });

const out = (over: Partial<TriageOutput> = {}): TriageOutput => ({
  intent: 'speaker_reply',
  sentiment_decision: 'accepts',
  mentions: { dates: [], people: [], organisations: [] },
  materials: NO,
  asks: [],
  needs_human: false,
  reason: '',
  confidence: 'high',
  ...over,
});

const c = (
  over: Partial<CaseResult> & {
    expectIntent?: string;
    expectNH?: boolean;
    expectAR?: boolean;
  } = {},
): CaseResult => ({
  id: 'x',
  expected: {
    intent: v((over.expectIntent ?? 'speaker_reply') as never),
    sentiment_decision: v('accepts' as const),
    materials: v(NO),
    needs_human: v(over.expectNH ?? false),
    action_required: v(over.expectAR ?? false),
  },
  output: out(),
  fabricatedSpans: 0,
  mentionSpans: 0,
  attempts: 1,
  invalidAttempts: 0,
  latenciesMs: [100],
  constrained: false,
  ...over,
});

describe('scoreModel', () => {
  it('per-field accuracy over ALL messages: a message with no valid answer is wrong', () => {
    const s = scoreModel([
      c({ output: out({ intent: 'speaker_reply' }) }),
      c({ output: out({ intent: 'other' }) }),
      c({ output: undefined, invalidAttempts: 2, attempts: 2 }),
      c({ output: out({ intent: 'speaker_reply' }) }),
    ]);
    expect(s.messages).toBe(4);
    expect(s.answered).toBe(3);
    expect(s.intent).toBe(0.5); // 2 of 4
  });

  it('materials is an exact match of all four flags', () => {
    const s = scoreModel([
      c({ output: out({ materials: NO }) }),
      c({ output: out({ materials: { ...NO, bio: true } }) }), // one flag wrong: the whole object is wrong
    ]);
    expect(s.materials).toBe(0.5);
  });

  it('needs_human precision and recall, from counts you can check by eye', () => {
    // truth: T T T F F F F ; predicted: T T F T F F F  -> TP 2, FN 1, FP 1, TN 3
    const truth = [true, true, true, false, false, false, false];
    const pred = [true, true, false, true, false, false, false];
    const s = scoreModel(
      truth.map((t, i) =>
        c({
          expectNH: t,
          output: out({ needs_human: pred[i] ?? false, reason: pred[i] ? 'r' : '' }),
        }),
      ),
    );
    expect(s.needsHuman).toEqual({
      truePositives: 2,
      falsePositives: 1,
      falseNegatives: 1,
      trueNegatives: 3,
      precision: 2 / 3,
      recall: 2 / 3,
      accuracy: 5 / 7,
    });
  });

  it('a message the model never answered is NOT flagged: a silent miss shows up as lost recall', () => {
    const s = scoreModel([
      c({ expectNH: true, output: undefined }),
      c({ expectNH: true, output: out({ needs_human: true, reason: 'r' }) }),
    ]);
    expect(s.needsHuman).toMatchObject({ truePositives: 1, falseNegatives: 1, recall: 0.5 });
  });

  it('a model that flags everything has recall 1 and visibly poor precision; one that flags nothing has recall 0', () => {
    const cases = (flag: boolean) =>
      [true, false, false, false].map((t) =>
        c({ expectNH: t, output: out({ needs_human: flag, reason: flag ? 'r' : '' }) }),
      );
    expect(scoreModel(cases(true)).needsHuman).toMatchObject({ recall: 1, precision: 0.25 });
    expect(scoreModel(cases(false)).needsHuman).toMatchObject({ recall: 0, precision: null }); // no positive predictions: precision undefined, not 0
  });

  it('no positives in the set makes recall undefined, not 1', () => {
    expect(scoreModel([c(), c()]).needsHuman.recall).toBeNull();
  });

  it('fabrication rate is spans not in the text over all spans, and counts the messages involved', () => {
    const s = scoreModel([
      c({ mentionSpans: 4, fabricatedSpans: 1 }),
      c({ mentionSpans: 2, fabricatedSpans: 1 }),
      c({ mentionSpans: 0 }),
    ]);
    expect(s.fabricationRate).toBeCloseTo(2 / 6);
    expect(s.casesWithFabrication).toBe(2);
    expect(scoreModel([c()]).fabricationRate).toBeNull(); // no spans: nothing to rate
  });

  it('validation failure rate is over ATTEMPTS, retries included', () => {
    const s = scoreModel([
      c({ attempts: 2, invalidAttempts: 1 }),
      c({ attempts: 1, invalidAttempts: 0 }),
      c({ attempts: 1, invalidAttempts: 0 }),
    ]);
    expect(s.validationFailureRate).toBe(0.25);
  });

  it('latency: median and p95 over every call; constrained if any call was', () => {
    const s = scoreModel([
      c({ latenciesMs: [100, 200] }),
      c({ latenciesMs: [300, 5000] }),
      c({ latenciesMs: [150] }),
    ]);
    expect(s.medianLatencyMs).toBe(200);
    expect(s.p95LatencyMs).toBeGreaterThan(300);
    expect(s.constrainedDecoding).toBe(false);
    expect(scoreModel([c({ constrained: true })]).constrainedDecoding).toBe(true);
    expect(scoreModel([c({ latenciesMs: [] })]).medianLatencyMs).toBeNull();
  });

  it('an empty set is all zeros, not NaN', () => {
    const s = scoreModel([]);
    expect([s.intent, s.materials, s.validationFailureRate]).toEqual([0, 0, 0]);
  });
});

describe('baselines (what a constant answer scores)', () => {
  const sample = loadGolden('corpus/sample/inbox-golden').map((g) => g.golden);
  it('the committed sample: speaker_reply is the majority class at 33%, one case is 7%', () => {
    const b = baselines(sample);
    expect(b.messages).toBe(15);
    expect(b.majorityIntent).toEqual({ intent: 'speaker_reply', count: 5, share: 5 / 15 });
    expect(b.oneCase).toBeCloseTo(1 / 15);
    expect(b.needsHumanPositives).toBe(2);
    expect(b.alwaysNoHumanAccuracy).toBeCloseTo(13 / 15);
  });

  it('a model that always answers the majority class scores exactly the baseline', () => {
    const b = baselines(sample);
    const always = sample.map((g) =>
      c({ expected: g.expected, output: out({ intent: 'speaker_reply' }) }),
    );
    expect(scoreModel(always).intent).toBe(b.majorityIntent?.share);
  });
});

describe('renderReport', () => {
  const sample = loadGolden('corpus/sample/inbox-golden').map((g) => g.golden);
  const report = renderReport({
    date: '2026-11-18',
    dir: 'corpus/sample/inbox-golden',
    source: 'fictional',
    seededBy: ['hand'],
    baselines: baselines(sample),
    scores: [
      {
        model: 'ollama:gpt-oss:20b',
        score: scoreModel(sample.map((g) => c({ expected: g.expected }))),
      },
    ],
  });

  it('states the corpus size, the per-class counts and the majority-class baseline next to the numbers', () => {
    expect(report).toContain('**15 files**');
    expect(report).toContain('speaker_reply 5');
    expect(report).toMatch(
      /\*\*Majority-class baseline for intent: 33% \(always answering `speaker_reply`, 5 of 15\)/,
    );
    expect(report).toContain('one case is 7% of a score');
  });
  it('says which model seeded the labels, that escalation is off and that decoding is not constrained', () => {
    expect(report).toContain('**Labels seeded by:** hand');
    expect(report).toMatch(/Escalation is disabled/);
    expect(report).toMatch(/no constrained decoding on Ollama Cloud/);
  });
  it('has a row per model and the needs_human counts', () => {
    expect(report).toContain('| ollama:gpt-oss:20b |');
    expect(report).toMatch(/needs_human, in counts/);
  });
});

describe('rules versus model: the report separates what code decided from what the model decided', () => {
  const cases = [
    // known sender: intent by code (correct), the rest by the model (sentiment wrong)
    c({ decidedBy: 'fixed-intent', output: out({ sentiment_decision: 'declines' }) }),
    c({ decidedBy: 'fixed-intent', output: out() }),
    // a rule: nothing reached a model; its defaults are "unclear", so sentiment is wrong against "accepts"
    c({
      decidedBy: 'rule',
      expectIntent: 'newsletter_or_noise',
      output: out({ intent: 'newsletter_or_noise', sentiment_decision: 'unclear' }),
    }),
    // unknown sender: the model decides everything (intent wrong)
    c({ decidedBy: 'model', output: out({ intent: 'other' }) }),
  ];
  it('intent is split into code-decided (rule + fixed-intent) and model-decided; the other fields into rule and model-asked', () => {
    const { split } = scoreModel(cases);
    expect(split.intent).toEqual({
      code: { n: 3, correct: 3 },
      model: { n: 1, correct: 0 },
    });
    expect(split.sentiment_decision).toEqual({
      code: { n: 1, correct: 0 },
      model: { n: 3, correct: 2 },
    });
    expect(split.needs_human.code.n + split.needs_human.model.n).toBe(4);
  });
  it('the combined intent figure is what hides it: 3 of 4, though the model alone got 0 of 1', () => {
    expect(scoreModel(cases).intent).toBe(0.75);
  });
  it('the report states, for each of the four fields, the two subsets apart', () => {
    const md = renderReport({
      date: '2026-11-27',
      dir: 'd',
      source: 'fictional',
      seededBy: ['hand'],
      baselines: baselines(loadGolden('corpus/sample/inbox-golden').map((g) => g.golden)),
      scores: [{ model: 'm', score: scoreModel(cases) }],
    });
    expect(md).toContain('## Decided by code, or by the model');
    expect(md).toContain('| m | intent | 3/3 (100%) | 0/1 (0%) |');
    for (const f of ['sentiment_decision', 'materials', 'needs_human'])
      expect(md).toMatch(new RegExp(`\\| m \\| ${f} \\|`));
  });
});

describe('several runs of one set: the spread, the messages that moved, and what the header says', () => {
  // three runs of the same two messages: m2's sentiment flips between runs
  const run = (m2Sentiment: 'accepts' | 'declines') => [
    c({ id: 'm1' }),
    c({ id: 'm2', output: out({ sentiment_decision: m2Sentiment }) }),
  ];
  const runs = [run('accepts'), run('declines'), run('accepts')];

  it('per field: correct per run, min, median, max, spread', () => {
    const s = spreadOf(runs).find((x) => x.field === 'sentiment_decision');
    expect(s).toEqual({
      field: 'sentiment_decision',
      correct: [2, 1, 2],
      min: 1,
      median: 2,
      max: 2,
      spread: 1,
    });
    expect(spreadOf(runs).find((x) => x.field === 'intent')?.spread).toBe(0);
  });

  it('names the message that moved, with its answer in each run', () => {
    expect(movedMessages(runs)).toEqual([
      {
        field: 'sentiment_decision',
        id: 'm2',
        expected: 'accepts',
        answers: ['accepts', 'declines', 'accepts'],
      },
    ]);
  });

  it('the tables show the run with the median total', () => {
    expect(representativeRun(runs)).toBe(0);
    // totals low, high, low: the median is a low run (the later of the two, ties ordered by run)
    expect(representativeRun([run('declines'), run('accepts'), run('declines')])).toBe(2);
  });

  const golden = [
    {
      expected: {
        intent: v('speaker_reply' as const),
        sentiment_decision: v('accepts' as const),
        materials: v(NO),
        needs_human: v(true),
        action_required: v(false),
      },
    },
    {
      expected: {
        intent: v('venue_reply' as const),
        sentiment_decision: v('declines' as const),
        materials: v(NO),
        needs_human: v(false),
        action_required: v(true),
      },
    },
  ] as unknown as Parameters<typeof baselines>[0];
  const report = (withRuns: boolean) =>
    renderReport({
      date: '2026-12-01',
      dir: 'x',
      source: 'fictional',
      seededBy: ['hand'],
      baselines: baselines(golden),
      scores: [{ model: 'm', score: scoreModel(runs[0] ?? []) }],
      ...(withRuns
        ? {
            runs: [
              { model: 'm', n: 3, shown: 1, spread: spreadOf(runs), moved: movedMessages(runs) },
            ],
          }
        : {}),
    });

  it('a single run says on its face that it is one sample', () => {
    expect(report(false)).toMatch(/\*\*One sample\.\*\* This report is a single run/);
    expect(report(false)).not.toMatch(/Run-to-run spread/);
  });

  it('several runs: the smallest readable difference, one line of its own, and the spread section', () => {
    const r = report(true);
    expect(r).toMatch(
      /- \*\*Smallest readable difference on this set: 1 message\(s\) \(50%\),\*\* the largest run-to-run spread observed over 3 identical runs \(`sentiment_decision`\)\. A comparison between prompts or models smaller than that is not a result\./,
    );
    expect(r).toMatch(
      /\| m \| sentiment_decision \| 2, 1, 2 \| 1 \(50%\) \| 2 \(100%\) \| 2 \(100%\) \| 1 \(50%\) \|/,
    );
    expect(r).toMatch(
      /\| m \| sentiment_decision \| m2 \| accepts \| accepts \/ declines \/ accepts \|/,
    );
    expect(r).toMatch(/the tables below show run 1 of 3/);
  });
});
