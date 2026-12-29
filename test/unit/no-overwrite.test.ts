import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WouldOverwriteError, assertNotOverwriting } from '../../src/privacy/no-overwrite.js';

describe('a write into a git-ignored file never silently replaces one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'no-overwrite-'));
  const existing = join(dir, 'marked.txt');
  writeFileSync(existing, 'real | f01 ...\n');

  it('a path that does not exist is fine', () => {
    expect(() => {
      assertNotOverwriting(join(dir, 'new.txt'));
    }).not.toThrow();
  });

  it('an existing file is refused, and the message says how to override', () => {
    expect(() => {
      assertNotOverwriting(existing);
    }).toThrow(WouldOverwriteError);
    expect(() => {
      assertNotOverwriting(existing);
    }).toThrow(/--overwrite/);
  });

  it('--overwrite replaces it, and says so', () => {
    const lines: string[] = [];
    assertNotOverwriting(existing, { overwrite: true, warn: (l) => lines.push(l) });
    expect(lines).toEqual([`--overwrite: replacing ${existing}.`]);
  });
});
