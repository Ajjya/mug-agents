import { percentile } from '../llm/usage.js';
import { deriveActionRequired } from './action.js';
import type { GoldenFile } from './golden.js';
import type { TriageOutput } from './triage.schema.js';

/** What one model did on one golden message. A case with no valid output is a miss, never skipped. */
export interface CaseResult {
  id: string;
  expected: Pick<
    GoldenFile['expected'],
    'intent' | 'sentiment_decision' | 'materials' | 'needs_human' | 'action_required'
  >;
  /** The schema-valid summary, or undefined when the model never produced one. */
  output?: TriageOutput | undefined;
  /**
   * Who fixed what, from the production `classify()` run on the golden file: `rule` (intent by code, no model
   * call), `fixed-intent` (intent by a sender-role lookup, the model asked for the rest) or `model` (the model
   * decided everything). Absent only in older callers: treated as `model`.
   */
  decidedBy?: 'rule' | 'fixed-intent' | 'model';
  /** Spans in `mentions` that are not in the text the model was given. */
  fabricatedSpans: number;
  mentionSpans: number;
  attempts: number;
  invalidAttempts: number;
  latenciesMs: number[];
  constrained: boolean;
}

/** Accuracy of one field on the messages code decided and on the messages the model decided, apart. */
export interface SplitCell {
  n: number;
  correct: number;
}
export const SCORED_FIELDS = [
  'intent',
  'sentiment_decision',
  'materials',
  'needs_human',
  'action_required',
] as const;
export type ScoredField = (typeof SCORED_FIELDS)[number];
export type FieldSplit = Record<ScoredField, { code: SplitCell; model: SplitCell }>;

/** A yes/no field where a miss is silent: accuracy alone hides it, so it is counted. */
export interface BinaryScore {
  accuracy: number;
  precision: number | null;
  recall: number | null;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  trueNegatives: number;
}

export interface ModelScore {
  split: FieldSplit;
  messages: number;
  answered: number;
  intent: number;
  sentiment_decision: number;
  /** Exact match of all four flags. */
  materials: number;
  needsHuman: BinaryScore;
  /** Derived in code from the model's answer (`deriveActionRequired`), scored against the human's label. */
  actionRequired: BinaryScore;
  /** Spans that are not verbatim in the text, over all spans reported. */
  fabricationRate: number | null;
  casesWithFabrication: number;
  /** Failed validations over all attempts (retries included). */
  validationFailureRate: number;
  medianLatencyMs: number | null;
  p95LatencyMs: number | null;
  constrainedDecoding: boolean;
}

const sameMaterials = (a: TriageOutput['materials'], b: TriageOutput['materials']): boolean =>
  a.abstract === b.abstract && a.bio === b.bio && a.photo === b.photo && a.slides === b.slides;

const ratio = (num: number, den: number): number | null => (den === 0 ? null : num / den);

/**
 * Intent is fixed by code for a message with a known sender role (or a rule), so one intent accuracy over
 * everything mostly reports the accuracy of an if-statement. The other three fields are code's only when the
 * message never reached a model (`rule`): their value is then the rule summary's empty default.
 */
export function splitScores(cases: readonly CaseResult[]): FieldSplit {
  const cell = (): SplitCell => ({ n: 0, correct: 0 });
  const out: FieldSplit = {
    intent: { code: cell(), model: cell() },
    sentiment_decision: { code: cell(), model: cell() },
    materials: { code: cell(), model: cell() },
    needs_human: { code: cell(), model: cell() },
    action_required: { code: cell(), model: cell() },
  };
  for (const c of cases) {
    const by = c.decidedBy ?? 'model';
    for (const f of SCORED_FIELDS) {
      const code = f === 'intent' ? by !== 'model' : by === 'rule';
      const target = out[f][code ? 'code' : 'model'];
      target.n++;
      if (isCorrect(c, f)) target.correct++;
    }
  }
  return out;
}

const flagsText = (m: TriageOutput['materials']): string =>
  (['abstract', 'bio', 'photo', 'slides'] as const).filter((k) => m[k]).join('+') || 'none';

/** What the case answered for one field, as text ("—" for no valid answer). */
export function answerOf(c: CaseResult, f: ScoredField): string {
  const o = c.output;
  if (f === 'action_required') return String(deriveActionRequired(o));
  if (!o) return '—';
  if (f === 'materials') return flagsText(o.materials);
  if (f === 'needs_human') return String(o.needs_human);
  return f === 'intent' ? o.intent : o.sentiment_decision;
}

/** Whether one case got one field right: the single definition every score uses. */
export function isCorrect(c: CaseResult, f: ScoredField): boolean {
  switch (f) {
    case 'intent':
      return c.output?.intent === c.expected.intent.value;
    case 'sentiment_decision':
      return c.output?.sentiment_decision === c.expected.sentiment_decision.value;
    case 'materials':
      return (
        c.output !== undefined && sameMaterials(c.output.materials, c.expected.materials.value)
      );
    case 'needs_human':
      return (c.output?.needs_human ?? false) === c.expected.needs_human.value;
    case 'action_required':
      return deriveActionRequired(c.output) === c.expected.action_required.value;
  }
}

// ---- several runs of the same set: the run-to-run spread ---------------------------------------

export interface FieldSpread {
  field: ScoredField;
  /** Correct answers in each run, in run order. */
  correct: number[];
  min: number;
  median: number;
  max: number;
  /** max - min, in messages. */
  spread: number;
}

const medianOf = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[m] ?? 0) : ((s[m - 1] ?? 0) + (s[m] ?? 0)) / 2;
};

/** Per field: how many messages each run got right, and the spread between the best and the worst run. */
export function spreadOf(runs: readonly (readonly CaseResult[])[]): FieldSpread[] {
  return SCORED_FIELDS.map((field) => {
    const correct = runs.map((cases) => cases.filter((c) => isCorrect(c, field)).length);
    const min = Math.min(...correct);
    const max = Math.max(...correct);
    return { field, correct, min, median: medianOf(correct), max, spread: max - min };
  });
}

/** A message whose answer for a field was not the same in every run: where a disagreement between runs lives. */
export interface MovedMessage {
  field: ScoredField;
  id: string;
  expected: string;
  /** The answer in each run, in run order. */
  answers: string[];
}

export function movedMessages(runs: readonly (readonly CaseResult[])[]): MovedMessage[] {
  const first = runs[0] ?? [];
  const moved: MovedMessage[] = [];
  for (const field of SCORED_FIELDS) {
    for (const c of first) {
      const answers = runs.map((cases) => {
        const same = cases.find((x) => x.id === c.id);
        return same ? answerOf(same, field) : '—';
      });
      if (new Set(answers).size > 1) {
        moved.push({ field, id: c.id, expected: expectedOf(c, field), answers });
      }
    }
  }
  return moved;
}

export function expectedOf(c: CaseResult, f: ScoredField): string {
  const e = c.expected;
  if (f === 'materials') return flagsText(e.materials.value);
  if (f === 'needs_human') return String(e.needs_human.value);
  if (f === 'action_required') return String(e.action_required.value);
  return f === 'intent' ? e.intent.value : e.sentiment_decision.value;
}

/** The run to show in the single-run tables: the one whose total of correct answers is the median. */
export function representativeRun(runs: readonly (readonly CaseResult[])[]): number {
  const totals = runs.map((cases, i) => ({
    i,
    t: cases.reduce((a, c) => a + SCORED_FIELDS.filter((f) => isCorrect(c, f)).length, 0),
  }));
  const sorted = [...totals].sort((a, b) => a.t - b.t || a.i - b.i);
  return sorted[Math.floor((sorted.length - 1) / 2)]?.i ?? 0;
}

function binary(
  cases: readonly CaseResult[],
  truthOf: (c: CaseResult) => boolean,
  predictedOf: (c: CaseResult) => boolean,
): BinaryScore {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (const c of cases) {
    const truth = truthOf(c);
    const predicted = predictedOf(c);
    if (truth && predicted) tp++;
    else if (!truth && predicted) fp++;
    else if (truth && !predicted) fn++;
    else tn++;
  }
  return {
    accuracy: cases.length === 0 ? 0 : (tp + tn) / cases.length,
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn),
    truePositives: tp,
    falsePositives: fp,
    falseNegatives: fn,
    trueNegatives: tn,
  };
}

export function scoreModel(cases: readonly CaseResult[]): ModelScore {
  const n = cases.length;
  const answered = cases.filter((c) => c.output !== undefined);
  const hits = (f: (c: CaseResult) => boolean): number => cases.filter(f).length / Math.max(n, 1);
  const spans = cases.reduce((a, c) => a + c.mentionSpans, 0);
  const fabricated = cases.reduce((a, c) => a + c.fabricatedSpans, 0);
  const attempts = cases.reduce((a, c) => a + c.attempts, 0);
  const invalid = cases.reduce((a, c) => a + c.invalidAttempts, 0);
  const latencies = cases.flatMap((c) => c.latenciesMs);
  return {
    split: splitScores(cases),
    messages: n,
    answered: answered.length,
    intent: hits((c) => isCorrect(c, 'intent')),
    sentiment_decision: hits((c) => isCorrect(c, 'sentiment_decision')),
    materials: hits((c) => isCorrect(c, 'materials')),
    // A case the model never answered is NOT flagged: a silent miss is exactly what recall must show.
    needsHuman: binary(
      cases,
      (c) => c.expected.needs_human.value,
      (c) => c.output?.needs_human ?? false,
    ),
    actionRequired: binary(
      cases,
      (c) => c.expected.action_required.value,
      (c) => deriveActionRequired(c.output),
    ),
    fabricationRate: ratio(fabricated, spans),
    casesWithFabrication: cases.filter((c) => c.fabricatedSpans > 0).length,
    validationFailureRate: ratio(invalid, attempts) ?? 0,
    medianLatencyMs: latencies.length > 0 ? percentile(latencies, 50) : null,
    p95LatencyMs: latencies.length > 0 ? percentile(latencies, 95) : null,
    constrainedDecoding: cases.some((c) => c.constrained),
  };
}

/** What constant answers would score: the numbers any accuracy figure has to be read against. */
export interface Baselines {
  messages: number;
  intentClasses: Record<string, number>;
  majorityIntent: { intent: string; count: number; share: number } | null;
  majoritySentiment: { value: string; share: number } | null;
  /** The most common exact set of the four materials flags, as `abstract+slides` (or `none`). */
  majorityMaterials: { value: string; share: number } | null;
  /** The more common needs_human answer, and what always giving it scores. */
  majorityNeedsHuman: { value: boolean; share: number } | null;
  /** Every scored field's majority answer and its share: what always giving it scores. */
  majority: Record<ScoredField, { value: string; share: number } | null>;
  needsHumanPositives: number;
  actionRequiredPositives: number;
  /** Always answering "no human needed". */
  alwaysNoHumanAccuracy: number;
  /** One case, as a share of the score. */
  oneCase: number;
}

/**
 * A field every label of which is the same value cannot be measured by the set: its majority baseline is 100%,
 * so any accuracy printed for it is the accuracy of a constant. The report says so instead of printing a number.
 */
export const unmeasurable = (b: Baselines, f: ScoredField): boolean =>
  b.messages > 0 && (b.majority[f]?.share ?? 0) === 1;

export function baselines(golden: readonly GoldenFile[]): Baselines {
  const n = golden.length;
  const count = (f: (g: GoldenFile) => string): [string, number][] => {
    const m = new Map<string, number>();
    for (const g of golden) m.set(f(g), (m.get(f(g)) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };
  const top = (c: [string, number][]): { value: string; share: number } | null =>
    c[0] ? { value: c[0][0], share: c[0][1] / n } : null;
  const intents = count((g) => g.expected.intent.value);
  const sentiments = count((g) => g.expected.sentiment_decision.value);
  const materials = count((g) => {
    const on = (['abstract', 'bio', 'photo', 'slides'] as const).filter(
      (k) => g.expected.materials.value[k],
    );
    return on.length === 0 ? 'none' : on.join('+');
  });
  const needsHuman = count((g) => String(g.expected.needs_human.value));
  const actionRequired = count((g) => String(g.expected.action_required.value));
  const positives = golden.filter((g) => g.expected.needs_human.value).length;
  const nh = top(needsHuman);
  return {
    messages: n,
    intentClasses: Object.fromEntries(intents),
    majorityIntent: intents[0]
      ? { intent: intents[0][0], count: intents[0][1], share: intents[0][1] / n }
      : null,
    majoritySentiment: top(sentiments),
    majorityMaterials: top(materials),
    majorityNeedsHuman: nh ? { value: nh.value === 'true', share: nh.share } : null,
    majority: {
      intent: top(intents),
      sentiment_decision: top(sentiments),
      materials: top(materials),
      needs_human: nh,
      action_required: top(actionRequired),
    },
    needsHumanPositives: positives,
    actionRequiredPositives: golden.filter((g) => g.expected.action_required.value).length,
    alwaysNoHumanAccuracy: n === 0 ? 0 : (n - positives) / n,
    oneCase: n === 0 ? 0 : 1 / n,
  };
}

const pct = (x: number | null): string => (x === null ? 'n/a' : `${(x * 100).toFixed(0)}%`);
const ms = (x: number | null): string =>
  x === null ? 'n/a' : x >= 1000 ? `${(x / 1000).toFixed(1)} s` : `${x.toFixed(0)} ms`;

export interface ReportInput {
  date: string;
  dir: string;
  source: string;
  seededBy: string[];
  baselines: Baselines;
  scores: { model: string; score: ModelScore }[];
  /** The golden set the prompt's definitions were written from, and when (see PROMPT_RULES_SOURCE). */
  /** The sampling parameters the provider request carries. */
  sampling?: string;
  /** The staleness check's own lines, as printed. */
  senderFacts?: readonly string[];
  rulesSource?: { set: string; date: string };
  /**
   * With several runs: per model, the spread per field and the messages that moved. The tables above then show
   * ONE run, `shown` (1-based), the one with the median total. Absent for a single run.
   */
  runs?: {
    model: string;
    n: number;
    shown: number;
    spread: FieldSpread[];
    moved: MovedMessage[];
  }[];
}

const NOT_MEASURABLE = 'not measurable';

/** The report, with the baseline and the corpus size next to the numbers, as the spec requires. */
export function renderReport(r: ReportInput): string {
  const b = r.baselines;
  const classes = Object.entries(b.intentClasses)
    .map(([k, v]) => `${k} ${String(v)}`)
    .join(', ');
  const cannot = SCORED_FIELDS.filter((f) => unmeasurable(b, f));
  /** A figure for a field, or "not measurable" when every label of that field is the same. */
  const fig = (f: ScoredField, x: number | null): string =>
    cannot.includes(f) ? NOT_MEASURABLE : pct(x);
  const baselineText = (f: ScoredField): string => {
    const m = b.majority[f];
    if (!m) return `${f} n/a`;
    const what =
      f === 'needs_human' || f === 'action_required' ? `always \`${m.value}\`` : `\`${m.value}\``;
    return `${f} ${pct(m.share)} (${what})`;
  };
  const sameSet =
    r.rulesSource !== undefined &&
    r.dir.replace(/\/+$/, '') === r.rulesSource.set.replace(/\/+$/, '');
  const lines = [
    `# Triage eval (${r.date})`,
    '',
    `- **Golden set:** \`${r.dir}\` (${r.source}), **${String(b.messages)} files**, every label verified.`,
    `- **What each number must beat** (the majority class: always giving the most common answer): ${SCORED_FIELDS.map(baselineText).join(', ')}.`,
    ...(cannot.length > 0
      ? [
          `- **Not measurable on this set:** ${cannot.map((f) => `\`${f}\` (every label is \`${b.majority[f]?.value ?? ''}\`)`).join(', ')}. A field whose majority baseline is 100% cannot be measured by the set: no accuracy is printed for it.`,
        ]
      : []),
    `- **One case is ${pct(b.oneCase)} of a score.**`,
    r.runs && r.runs.length > 0
      ? (() => {
          const all = r.runs.flatMap((x) => x.spread.filter((s) => !cannot.includes(s.field)));
          const worst = all.reduce(
            (a, s) => (s.spread > a.spread ? s : a),
            all[0] ?? { spread: 0, field: 'intent' as ScoredField },
          );
          const n = r.runs[0]?.n ?? 0;
          return `- **Smallest readable difference on this set: ${String(worst.spread)} message(s) (${pct(b.messages === 0 ? 0 : worst.spread / b.messages)}),** the largest run-to-run spread observed over ${String(n)} identical runs (\`${worst.field}\`). A comparison between prompts or models smaller than that is not a result.`;
        })()
      : '- **One sample.** This report is a single run: its numbers carry a run-to-run spread that was not measured. Run with `--runs N` to measure it before comparing anything.',
    ...(r.rulesSource
      ? [
          sameSet
            ? `- **Not an independent estimate.** The prompt's definitions were written on ${r.rulesSource.date} from reading THIS set (\`${r.rulesSource.set}\`), the same files these numbers score: the result is a baseline-plus-definitions number. An independent estimate of accuracy needs messages nobody has read.`
            : `- The prompt's definitions were written on ${r.rulesSource.date} from reading \`${r.rulesSource.set}\`, not this set.`,
        ]
      : []),
    '',
    `Escalation is disabled: each model runs alone on a one-rung ladder, with the same prompt and the same redaction as production. Prompt plus validate plus retry (no constrained decoding on Ollama Cloud).`,
    '',
    ...(r.sampling
      ? [
          `**Sampling parameters sent to the provider:** ${r.sampling}. Production sends the same: one request builder for both. A parameter not sent takes the server's default, which this report does not know.`,
          '',
        ]
      : []),
    ...(r.senderFacts
      ? ['**Sender facts against the contacts today:**', '', '```', ...r.senderFacts, '```', '']
      : []),
    `**Labels seeded by:** ${r.seededBy.join(', ')}. A set seeded from one model's output anchors on that model; what limits it is that a human verified every field and that this eval measures *other* models against it.`,
    '',
    '## Corpus',
    '',
    `- Messages per intent: ${classes}.`,
    `- **Majority-class baseline for intent: ${b.majorityIntent ? `${pct(b.majorityIntent.share)} (always answering \`${b.majorityIntent.intent}\`, ${String(b.majorityIntent.count)} of ${String(b.messages)})` : 'n/a'}.** Read every intent accuracy below against it.`,
    `- Majority baseline for sentiment_decision: ${b.majoritySentiment ? `${pct(b.majoritySentiment.share)} (\`${b.majoritySentiment.value}\`)` : 'n/a'}.`,
    `- \`needs_human\` (the model's safety flag) is true for ${String(b.needsHumanPositives)} of ${String(b.messages)}; always answering "no human needed" scores ${pct(b.alwaysNoHumanAccuracy)} accuracy with 0% recall.`,
    `- \`action_required\` (the organiser must act or answer) is true for ${String(b.actionRequiredPositives)} of ${String(b.messages)}. It is derived in code, never asked of the model: true for a \`calendar_invite\` (an invitation needs an RSVP) and a \`document_share\` (it has to be opened and filed), otherwise when \`sentiment_decision\` is \`asks_question\`.`,
    `- **With ${String(b.messages)} messages, one case is ${pct(b.oneCase)} of a score.** Differences of one or two cases are noise.`,
    '',
    '## Per model',
    '',
    ...(r.runs && r.runs.length > 0
      ? r.runs.map(
          (x) =>
            `${x.model}: the tables below show run ${String(x.shown)} of ${String(x.n)}, the run with the median total of correct answers. The spread over all runs is in "Run-to-run spread".`,
        )
      : []),
    ...(r.runs && r.runs.length > 0 ? [''] : []),
    '| Model | intent (code + model) | sentiment_decision | materials | needs_human precision | needs_human recall | action_required | action_required precision | action_required recall | fabricated spans | validation failures | median | p95 | constrained |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...r.scores.map(
      ({ model, score: s }) =>
        `| ${model} | ${fig('intent', s.intent)} | ${fig('sentiment_decision', s.sentiment_decision)} | ${fig('materials', s.materials)} | ${fig('needs_human', s.needsHuman.precision)} | ${fig('needs_human', s.needsHuman.recall)} | ${fig('action_required', s.actionRequired.accuracy)} | ${fig('action_required', s.actionRequired.precision)} | ${fig('action_required', s.actionRequired.recall)} | ${pct(s.fabricationRate)} (${String(s.casesWithFabrication)} msg) | ${pct(s.validationFailureRate)} | ${ms(s.medianLatencyMs)} | ${ms(s.p95LatencyMs)} | ${s.constrainedDecoding ? 'yes' : 'no'} |`,
    ),
    '',
    'Columns: accuracy is correct over all messages (a message with no valid answer counts as wrong); `materials` is an exact match of all four flags; `action_required` is the code-derived candidate against the human label; fabricated spans are `mentions` entries that are not a verbatim span of the text the model was given (substring search in code, on the first valid answer, so the eval sees what production would refuse and retry); validation failures are failed validations over all attempts, retries included.',
    '',
    '## Decided by code, or by the model',
    '',
    "The eval runs the production `classify()` first, as production does. A message with a known sender role (or a rule match) has its **intent fixed by code**; a message that matches a rule is not sent to a model at all, so its sentiment, materials, needs_human and action_required are the rule summary's empty defaults. One accuracy figure per field would therefore mostly report the accuracy of an if-statement. Per field, the messages code decided and the messages the model decided are scored apart (correct / messages):",
    '',
    '| Model | field | decided by code | decided by the model |',
    '|---|---|---|---|',
    ...r.scores.flatMap(({ model, score: s }) =>
      SCORED_FIELDS.map((f) => {
        const cellText = (c: SplitCell): string =>
          cannot.includes(f)
            ? NOT_MEASURABLE
            : c.n === 0
              ? '0 messages'
              : `${String(c.correct)}/${String(c.n)} (${pct(c.correct / c.n)})`;
        return `| ${model} | ${f} | ${cellText(s.split[f].code)} | ${cellText(s.split[f].model)} |`;
      }),
    ),
    '',
    "The model's own skill is the right-hand column. The combined columns above include the messages code decided: read them with this table.",
    '',
    ...countsTable(
      'needs_human',
      'A missed "I am not sure" is a silent wrong answer; a model that always flags is useless. Both columns matter.',
      (s) => s.needsHuman,
    ),
    ...countsTable(
      'action_required',
      'A missed action is a message nobody answers; a candidate that flags everything is no filter. Both columns matter.',
      (s) => s.actionRequired,
    ),
    ...(r.runs && r.runs.length > 0 ? spreadSection(r.runs) : []),
  ];
  return lines.join('\n');

  function spreadSection(runs: NonNullable<ReportInput['runs']>): string[] {
    const out = [
      '## Run-to-run spread',
      '',
      `The same set, the same prompt, the same model, ${String(runs[0]?.n ?? 0)} times. Correct answers out of ${String(b.messages)}:`,
      '',
      '| Model | field | per run | min | median | max | spread |',
      '|---|---|---|---|---|---|---|',
    ];
    for (const x of runs)
      for (const s of x.spread)
        out.push(
          cannot.includes(s.field)
            ? `| ${x.model} | ${s.field} | ${NOT_MEASURABLE} | | | | |`
            : `| ${x.model} | ${s.field} | ${s.correct.join(', ')} | ${String(s.min)} (${pct(s.min / b.messages)}) | ${String(s.median)} (${pct(s.median / b.messages)}) | ${String(s.max)} (${pct(s.max / b.messages)}) | ${String(s.spread)} (${pct(s.spread / b.messages)}) |`,
        );
    out.push('', '### Messages that moved between runs', '');
    for (const x of runs) {
      const moved = x.moved.filter((m) => !cannot.includes(m.field));
      if (moved.length === 0) {
        out.push(`${x.model}: no message changed its answer between runs.`, '');
        continue;
      }
      out.push('| Model | field | message | label | answer in each run |', '|---|---|---|---|---|');
      for (const m of moved)
        out.push(
          `| ${x.model} | ${m.field} | ${m.id} | ${m.expected} | ${m.answers.join(' / ')} |`,
        );
      out.push('');
    }
    return out;
  }

  function countsTable(
    f: ScoredField,
    note: string,
    pick: (s: ModelScore) => BinaryScore,
  ): string[] {
    if (cannot.includes(f))
      return [
        `### ${f}, in counts`,
        '',
        `${NOT_MEASURABLE} on this set: every label is \`${b.majority[f]?.value ?? ''}\`.`,
        '',
      ];
    return [
      `### ${f}, in counts`,
      '',
      '| Model | caught (TP) | false alarms (FP) | missed (FN) | correctly quiet (TN) | no valid answer |',
      '|---|---|---|---|---|---|',
      ...r.scores.map(({ model, score: s }) => {
        const x = pick(s);
        return `| ${model} | ${String(x.truePositives)} | ${String(x.falsePositives)} | ${String(x.falseNegatives)} | ${String(x.trueNegatives)} | ${String(s.messages - s.answered)} |`;
      }),
      '',
      note,
      '',
    ];
  }
}
