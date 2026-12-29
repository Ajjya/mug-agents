import type { LlmCallRecord } from '../llm/model.types.js';
import { StructuredOutputError } from '../llm/errors.js';
import type { StructuredCall } from '../llm/structured.js';
import { classifyGolden, type GoldenFile } from './golden.js';
import { redactForTriage } from './redact.js';
import { ruleSummary } from './rules.js';
import type { CaseResult } from './triage.metrics.js';
import { triagePrompt } from './triage.js';
import {
  type TriageOutput,
  fabricatedSpans,
  triageOutputLenientSchema,
  triageRestLenientSchema,
} from './triage.schema.js';

/**
 * ONE golden message through the triage exactly as production runs it, built from the golden file ALONE:
 * `classifyGolden` (the production `classify()` on the file's sender facts), then, only if classify leaves
 * something open, the production `triagePrompt()` on the file's body and attachments, with the intent code
 * fixed when it did. Nothing else is read: test/unit/inbox-golden-drift.test.ts pins that.
 * A provider failure is thrown (it is not a model failure); a model that never answers is a miss.
 */
export async function runGoldenCase(
  g: GoldenFile,
  call: StructuredCall,
  maxChars: number,
): Promise<CaseResult> {
  const { verdict } = classifyGolden(g);
  const base = (decidedBy: 'rule' | 'fixed-intent' | 'model') => ({
    id: g.id,
    expected: g.expected,
    decidedBy,
  });
  if (verdict.mode === 'rule') {
    // Decided in code, no model: what production stores, and no spans, so nothing can be fabricated.
    const s = ruleSummary(verdict.intent, verdict.decidedBy);
    const output: TriageOutput = {
      intent: s.intent,
      sentiment_decision: s.sentiment_decision,
      mentions: s.mentions,
      materials: s.materials,
      asks: s.asks,
      needs_human: s.needs_human,
      reason: s.reason,
      confidence: s.confidence,
    };
    return {
      ...base('rule'),
      output,
      fabricatedSpans: 0,
      mentionSpans: 0,
      attempts: 0,
      invalidAttempts: 0,
      latenciesMs: [],
      constrained: false,
    };
  }
  const text = redactForTriage(g.body, maxChars);
  const fixed = verdict.mode === 'fixed-intent' ? verdict.intent : undefined;
  const results = (
    calls: readonly LlmCallRecord[],
    output: TriageOutput | undefined,
  ): CaseResult => ({
    ...base(verdict.mode),
    output,
    fabricatedSpans: output ? fabricatedSpans(output.mentions, text).length : 0,
    mentionSpans: output
      ? output.mentions.dates.length +
        output.mentions.people.length +
        output.mentions.organisations.length
      : 0,
    attempts: calls.length,
    invalidAttempts: calls.filter((c) => c.outcome !== 'valid').length,
    latenciesMs: calls.filter((c) => c.latencyMs > 0).map((c) => c.latencyMs),
    constrained: calls.some((c) => c.constrained),
  });
  try {
    if (fixed) {
      const r = await call(triageRestLenientSchema, triagePrompt(text, g.attachments, fixed), {
        node: 'triage-eval',
      });
      const { intent: _ignored, ...rest } = r.value;
      return results(r.calls, { ...rest, intent: fixed });
    }
    const r = await call(triageOutputLenientSchema, triagePrompt(text, g.attachments), {
      node: 'triage-eval',
    });
    return results(r.calls, r.value);
  } catch (err) {
    if (err instanceof StructuredOutputError) return results(err.attempts, undefined);
    throw err;
  }
}
