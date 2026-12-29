import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A speaker's address comes in by exactly two paths, both a human's: SEEDED (the speakers seed file) and ADOPTED
 * (`inbox link --adopt-address`, from a message's parsed From header). Nothing a model produces may ever become an
 * address (SpeakerInputSchema.emails). This scan is what keeps that true: it fails when any other file in src/ or
 * scripts/ sets a speaker's `emails` or `emailSources`, so a new writer has to be added here, on purpose, with its
 * reason, and a reviewer sees it.
 */

/** Files allowed to SET the field, and why. Anything else that matches is a failure. */
const ALLOWED: Record<string, string> = {
  'src/retrieval/seed-speakers.ts': 'SEEDED: addresses the organiser typed in the seed file',
  'src/inbox/inbox.service.ts':
    'ADOPTED: `inbox link --adopt-address`, the parsed From of a linked message',
  'src/mongo/migrate-speaker-contacts.ts':
    'moves the legacy `email` field into `emails`: adds no address',
  'src/mongo/indexes.ts': 'the unique index on emails: an index definition, not a write',
  'src/repositories/speakers.repository.ts': 'findByEmail: a query filter, not a write',
  'src/agents/speakers/speakers.service.ts': '`show`: a read-only view of the stored record',
  'src/domain/speaker.schema.ts': 'the schema itself',
  'src/events/new-speaker.ts':
    'M5: a person confirmed by the organiser from a name and LinkedIn, always with emails: [] (adds no address)',
};

const SETS_FIELD = /\bemail(?:s|Sources)\s*:/;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

const stripComments = (code: string): string =>
  code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe("a speaker's address is set by the seed and by adopt-address, and by nothing else", () => {
  it('no other file in src/ or scripts/ sets emails or emailSources', () => {
    const offenders = [...files('src'), ...files('scripts')]
      .map((f) => f.split('\\').join('/'))
      .filter((f) => !(f in ALLOWED))
      .filter((f) => SETS_FIELD.test(stripComments(readFileSync(f, 'utf8'))));
    expect(offenders).toEqual([]);
  });

  it('every allowed file still exists (a stale entry would silently widen the list)', () => {
    for (const f of Object.keys(ALLOWED)) expect(statSync(f).isFile(), f).toBe(true);
  });

  it('nothing under src/llm, src/inbox/triage* or src/agents writes a speaker address', () => {
    const modelSide = [
      ...files('src/llm'),
      ...files('src/agents'),
      ...files('src/inbox').filter((f) => /triage/.test(f)),
    ].filter((f) => !(f.split('\\').join('/') in ALLOWED));
    for (const f of modelSide) {
      expect(SETS_FIELD.test(stripComments(readFileSync(f, 'utf8'))), f).toBe(false);
    }
  });
});
