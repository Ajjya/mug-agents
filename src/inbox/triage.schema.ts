import { z } from 'zod';
import {
  type Mentions,
  MaterialsSchema,
  TRIAGE_CONFIDENCE,
  TRIAGE_DECISIONS,
  TRIAGE_INTENTS,
} from '../domain/inbox.schema.js';

/**
 * The LLM-facing triage schema (spec 7.1), separate from the domain schemas as always. The model emits
 * nothing that could be written straight into a domain record: no ids, no status values, no
 * normalised dates. `mentions` are verbatim spans, and code checks that each one really appears in
 * the text the model was given: a span that does not is a fabrication, refused and retried.
 */

const span = z.string().trim().min(1).max(200);
const spans = z.array(span).max(20);

const TriageOutputBaseSchema = z
  .object({
    intent: z.enum(TRIAGE_INTENTS),
    sentiment_decision: z.enum(TRIAGE_DECISIONS),
    mentions: z.object({ dates: spans, people: spans, organisations: spans }).strict(),
    materials: MaterialsSchema,
    asks: z.array(z.string().trim().min(1).max(200)).max(10),
    needs_human: z.boolean(),
    reason: z.string().trim().max(300),
    confidence: z.enum(TRIAGE_CONFIDENCE),
  })
  .strict();

/**
 * Contradictions inside one answer, refused and retried in production AND in the eval (they are not a
 * fabrication to observe, just an answer that cannot be stored): a `needs_human` with no reason, and a
 * `sends_material` with no materials flag set.
 */
function consistency(
  value: {
    needs_human: boolean;
    reason: string;
    sentiment_decision: string;
    materials: Record<string, boolean>;
  },
  ctx: z.core.$RefinementCtx,
): void {
  if (value.needs_human && value.reason.trim() === '') {
    ctx.addIssue({
      code: 'custom',
      path: ['reason'],
      message: 'is required when needs_human is true',
    });
  }
  if (
    value.sentiment_decision === 'sends_material' &&
    !Object.values(value.materials).some(Boolean)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['sentiment_decision'],
      message:
        'is sends_material but no materials flag is true: set the flag for what this message contains or attaches, or choose another sentiment_decision',
    });
  }
}

/**
 * The same schema WITHOUT the fabrication check. The eval uses it so that a fabricated span is
 * OBSERVED (and counted, by substring search in code) rather than silently retried away: production
 * refuses and retries one, but the eval is measuring what the model does on its own. The consistency checks
 * stay: production retries those, so the eval does too.
 */
export const triageOutputLenientSchema = TriageOutputBaseSchema.superRefine(consistency);

/** Lenient, as above, for a message whose intent code fixed: `intent` is ignored if the model emits it anyway. */
export const triageRestLenientSchema = TriageOutputBaseSchema.omit({ intent: true })
  .extend({ intent: z.unknown().optional() })
  .superRefine(consistency);

export type TriageOutput = z.infer<typeof TriageOutputBaseSchema>;
/** What the model returns when the sender is already known: everything except `intent`, which code fixed. */
export type TriageRestOutput = Omit<TriageOutput, 'intent'>;

/** Whitespace-collapsed, case-folded: "verbatim" tolerates a client's line wrapping, not invention. */
export const normaliseForSearch = (s: string): string =>
  s.replace(/\s+/g, ' ').trim().toLowerCase();

export const spanInText = (candidate: string, text: string): boolean =>
  normaliseForSearch(text).includes(normaliseForSearch(candidate));

/** The spans (as `kind[index]`) that do NOT appear in the text: the fabrication check, in code. */
export function fabricatedSpans(mentions: Mentions, text: string): string[] {
  const hay = normaliseForSearch(text);
  const out: string[] = [];
  for (const kind of ['dates', 'people', 'organisations'] as const) {
    mentions[kind].forEach((s, i) => {
      if (!hay.includes(normaliseForSearch(s))) out.push(`${kind}[${String(i)}]`);
    });
  }
  return out;
}

/**
 * Built per message, from the text the model was given. Issue messages never echo a span: they end up
 * in stored records and error messages, and must not carry text the model produced.
 */
export function triageOutputSchema(text: string): z.ZodType<TriageOutput>;
export function triageOutputSchema(text: string, intentFixed: true): z.ZodType<TriageRestOutput>;
export function triageOutputSchema(
  text: string,
  intentFixed = false,
): z.ZodType<TriageOutput> | z.ZodType<TriageRestOutput> {
  const base: z.ZodType<TriageRestOutput> = intentFixed
    ? // A model told not to emit `intent` sometimes does anyway. Its value is ignored (code fixed the intent):
      // refusing the whole answer for an ignored field would only cost a retry.
      TriageOutputBaseSchema.omit({ intent: true }).extend({ intent: z.unknown().optional() })
    : TriageOutputBaseSchema;
  return base.superRefine((value, ctx) => {
    for (const where of fabricatedSpans(value.mentions, text)) {
      const [kind, idx] = where.replace(']', '').split('[') as [string, string];
      ctx.addIssue({
        code: 'custom',
        path: ['mentions', kind, Number(idx)],
        message: 'is not a verbatim span of the email text: copy spans exactly as written, or omit',
      });
    }
    consistency(value, ctx);
  });
}

// ---- materials against attachments: cross-checked in code, never by the model -------------------

export interface AttachmentInfo {
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

const isImage = (a: AttachmentInfo): boolean => a.mimeType.startsWith('image/');
const isPresentation = (a: AttachmentInfo): boolean =>
  /presentation|powerpoint|keynote|opendocument\.presentation/.test(a.mimeType) ||
  a.mimeType === 'application/pdf';

/**
 * What the sender says they are providing, against what is actually attached. Flags disagreements for
 * a human; it never changes what the model said. An abstract or a bio may be in the text itself, and
 * slides may be a link, so those are noted, not accused.
 */
export function crossCheckMaterials(
  materials: TriageOutput['materials'],
  attachments: readonly AttachmentInfo[],
): string[] {
  const flags: string[] = [];
  const images = attachments.filter(isImage).length;
  const decks = attachments.filter(isPresentation).length;
  if (materials.photo && images === 0)
    flags.push('photo: the sender says a photo is provided but no image is attached');
  if (!materials.photo && images > 0)
    flags.push('photo: an image is attached but the message does not say a photo is provided');
  if (materials.slides && decks === 0)
    flags.push(
      'slides: the sender says slides are provided but no presentation or PDF is attached (a link, perhaps)',
    );
  if (!materials.slides && decks > 0)
    flags.push(
      'slides: a presentation or PDF is attached but the message does not say slides are provided',
    );
  return flags;
}
