import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * M5: the event record calls a model in exactly THREE places: speaker intake, suggest, and receipts. Each sits behind
 * per-field confirmation. This scan makes the boundary checkable: a new caller fails the build, on purpose.
 *
 * Receipts is not built yet (it waits on two answers about the expense form). When it is, it joins this list, and
 * this comment changes with it.
 *
 * And, recorded as a property: importing the organiser's document is deterministic and calls no model. Nothing the
 * import reaches, transitively, imports the LLM layer.
 */

const MODEL_CALLERS = [
  'src/events/speaker-intake.ts',
  'src/events/suggest.ts',
  'src/events/receipt-read.ts',
];

const read = (f: string): string => readFileSync(f, 'utf8');
const code = (f: string): string =>
  read(f)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

const LLM_IMPORT = /from\s+['"][^'"]*\/llm\/[^'"]*['"]/;
const MODEL_USE = /\b(?:StructuredCall|STRUCTURED_CALL|callStructured|LlmProvider)\b/;

const eventFiles = readdirSync('src/events')
  .filter((n) => n.endsWith('.ts'))
  .map((n) => `src/events/${n}`);

/**
 * VALUE imports of a source file (relative ones), resolved to repository paths (.js -> .ts). `import type` is erased
 * at run time and cannot call anything, so it is not followed.
 */
function localImports(f: string): string[] {
  const valueOnly = code(f).replace(
    /^\s*(?:import|export)\s+type\b[\s\S]*?from\s+['"][^'"]+['"];?/gm,
    '',
  );
  return [...valueOnly.matchAll(/(?:from|import\()\s*['"](\.{1,2}\/[^'"]+)['"]/g)].map((m) =>
    normalize(join(dirname(f), (m[1] ?? '').replace(/\.js$/, '.ts')))
      .split('\\')
      .join('/'),
  );
}

function reach(start: string): Set<string> {
  const seen = new Set<string>();
  const todo = [start];
  while (todo.length > 0) {
    const f = todo.pop() as string;
    if (seen.has(f)) continue;
    seen.add(f);
    try {
      todo.push(...localImports(f));
    } catch {
      // not a file we can read (a type-only path that does not exist): nothing more to follow
    }
  }
  return seen;
}

describe('the event record calls a model in exactly these places', () => {
  it('only speaker intake, suggest and receipts use a model, among src/events', () => {
    const users = eventFiles.filter((f) => LLM_IMPORT.test(code(f)) || MODEL_USE.test(code(f)));
    expect(users.sort()).toEqual([...MODEL_CALLERS].sort());
  });

  it('the event CLI hands the model only to intake, suggest and receipts', () => {
    const cli = code('scripts/event.ts') + code('scripts/event-expense.ts');
    const handed = [
      ...cli.matchAll(
        /\b(extractSpeaker|extractVenue|suggestFromMail|readReceipt|receiptsCommand)\([^)]*?\bcall\b/g,
      ),
    ].map((m) => m[1]);
    expect(new Set(handed)).toEqual(
      new Set([
        'extractSpeaker',
        'extractVenue',
        'suggestFromMail',
        'receiptsCommand',
        'readReceipt',
      ]),
    );
    // The CLI obtains the model call in exactly three branches: intake, suggest, receipts.
    const gets = [...cli.matchAll(/app\.get<StructuredCall>\(STRUCTURED_CALL/g)];
    expect(gets).toHaveLength(3);
  });

  it('the expense rules, the form reader and the receipt text reader call no model, transitively', () => {
    for (const root of [
      'src/events/expense-rules.ts',
      'src/events/expense-form.ts',
      'src/events/receipt-text.ts',
    ]) {
      const offenders = [...reach(root)].filter(
        (f) => f.includes('/llm/') || MODEL_CALLERS.includes(f),
      );
      expect(offenders, root).toEqual([]);
    }
  });

  it('PROPERTY: importing the document is deterministic and reaches no model, transitively', () => {
    const roots = [
      'src/events/docx.ts',
      'src/events/import-document.ts',
      'src/events/import-plan.ts',
      'src/events/import-apply.ts',
    ];
    for (const root of roots) {
      const reached = [...reach(root)];
      const offenders = reached.filter((f) => f.includes('/llm/') || MODEL_CALLERS.includes(f));
      expect(offenders, root).toEqual([]);
    }
  });

  it('M6/M7: the Telegram transport reaches no model; the intake reaches one only through speaker intake and receipts', () => {
    const telegram = readdirSync('src/telegram')
      .filter((n) => n.endsWith('.ts'))
      .map((n) => `src/telegram/${n}`);
    for (const f of telegram) {
      expect(LLM_IMPORT.test(code(f)) || MODEL_USE.test(code(f)), f).toBe(false);
      const offenders = [...reach(f)].filter(
        (x) => x.includes('/llm/') || MODEL_CALLERS.includes(x),
      );
      expect(offenders, f).toEqual([]);
    }
    // The intake's pipeline (src/intake, the web page's too) calls no model itself: the module hands the call to
    // speaker intake (notes) and to the receipt reader (receipts), nothing else.
    for (const f of [
      'src/intake/proposal.service.ts',
      ...readdirSync('src/web').map((n) => `src/web/${n}`),
    ]) {
      // Followed up to the two allowed callers, not into them: what THEY import is theirs.
      // The intake module is the wiring (checked below): it names the model call and hands it on.
      const allowed = [
        'src/events/speaker-intake.ts',
        'src/events/receipt-read.ts',
        'src/intake/intake.module.ts',
      ];
      const seen = new Set<string>();
      const todo = [f];
      while (todo.length > 0) {
        const x = todo.pop() as string;
        if (seen.has(x)) continue;
        seen.add(x);
        if (allowed.includes(x)) continue;
        try {
          todo.push(...localImports(x));
        } catch {
          // not a source file
        }
      }
      const offenders = [...seen].filter(
        (x) => x.includes('/llm/') || (MODEL_CALLERS.includes(x) && !allowed.includes(x)),
      );
      expect(offenders, f).toEqual([]);
    }
    const wiring = code('src/intake/intake.module.ts');
    const handed = [...wiring.matchAll(/\b(\w+)\([^()]*\bcall\b/g)].map((m) => m[1]);
    // M9: and to the mail pass, which reaches the model only through suggest's readMailFacts (checked below).
    expect(new Set(handed)).toEqual(new Set(['extractNote', 'readReceiptFile', 'mailPassFor']));
    const mailFiles = readdirSync('src/intake/mail')
      .filter((n) => n.endsWith('.ts'))
      .map((n) => `src/intake/mail/${n}`);
    for (const f of mailFiles) {
      // Only the type of the call is named here; the one value import that reaches a model is suggest.ts.
      expect(MODEL_USE.test(code(f)) && !/import type \{[^}]*StructuredCall/.test(code(f)), f).toBe(
        false,
      );
      const direct = localImports(f).filter(
        (x) => x.includes('/llm/') || MODEL_CALLERS.includes(x),
      );
      expect(
        direct.filter((x) => x !== 'src/events/suggest.ts'),
        f,
      ).toEqual([]);
    }
    expect(code('src/intake/mail/mail-pass.ts')).toMatch(/\breadMailFacts\(\s*this\.d\.call\b/);
    const receipt = code('src/intake/receipt/receipt.ts');
    expect(new Set([...receipt.matchAll(/\b(\w+)\(\s*call\b/g)].map((m) => m[1]))).toEqual(
      new Set(['readReceipt', 'describeParts']),
    );
    expect(code('scripts/telegram.ts')).not.toMatch(MODEL_USE);
  });

  it('the scan sees what it should (the matchers are not vacuous)', () => {
    expect(LLM_IMPORT.test("import type { StructuredCall } from '../llm/structured.js';")).toBe(
      true,
    );
    expect(eventFiles.length).toBeGreaterThan(8);
    expect(reach('src/events/import-apply.ts').has('src/events/local-time.ts')).toBe(true);
    // A value import of the LLM layer WOULD be seen:
    expect(reach('src/events/speaker-intake.ts').size).toBeGreaterThan(0);
    expect([...reach('scripts/event.ts')].some((f) => f.includes('/llm/'))).toBe(true);
  });
});
