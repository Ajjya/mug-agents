import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The parked drafts code (M4b, off), by its source. These stood in the inbox's and the transports' own tests; a test of
 * live code reads no parked file, so they are here, with the rest of the parked code's tests.
 */
const DIR = 'parked/drafts';
const files = readdirSync(DIR).filter((f) => f.endsWith('.ts'));
const read = (f: string): string => readFileSync(join(DIR, f), 'utf8');

describe('the parked drafts code, by its source', () => {
  it('reads a body in exactly one place, and calls no model', () => {
    const code = read('drafts.service.ts')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(code.match(/\.getRawBody\(/g)).toHaveLength(1);
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((f) => /from\s+['"][^'"]*\/llm\//.test(read(f)))).toEqual([]);
  });

  it("inReplyTo is a draft's own header, made of the original's Message-ID", () => {
    const uses = read('threading.ts').match(/.*\binReplyTo\b.*/g);
    expect(uses?.map((l) => l.trim())).toEqual([
      'inReplyTo?: string;',
      'inReplyTo: source.rfcMessageId,',
    ]);
  });

  it('labelIds, which differ between the transports, are read by nothing', () => {
    expect(files.filter((f) => read(f).includes('labelIds'))).toEqual([]);
  });
});
