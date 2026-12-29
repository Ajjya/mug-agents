import { declareWrite } from '../record/provenance.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { checkSpeakerAddress } from '../domain/speaker-address.js';
import {
  SPEAKER_HANDLE_RE,
  SpeakerInputSchema,
  type Speaker,
  type SpeakerEmailSource,
  type SpeakerInput,
} from '../domain/speaker.schema.js';
import { assertGitIgnored, type GitIgnoredOptions } from '../privacy/git-ignored.js';
import type { SpeakersRepository } from '../repositories/speakers.repository.js';
import { CorpusError, loadCorpus } from './corpus.js';

/**
 * One speaker in a seed file. Strict. Written by a human, by hand, never extracted from the corpus or produced by a
 * model (see specs/M3-retrieval.md 3.3, and SpeakerInputSchema.emails: nothing a model produces becomes an address).
 */
export const SeedSpeakerSchema = z
  .object({
    handle: z.string().regex(SPEAKER_HANDLE_RE),
    name: SpeakerInputSchema.shape.name,
    preferredName: SpeakerInputSchema.shape.preferredName,
    topics: SpeakerInputSchema.shape.topics,
    searchSummary: SpeakerInputSchema.shape.searchSummary,
    /**
     * The FILE's one source for a LinkedIn URL is `links.linkedin`: it is what you write, and the loader ROUTES it
     * into `handles.linkedin` (a URL has one home in the database). `handles` stays accepted but is not required.
     * If an entry carries BOTH and they differ, loading fails, naming the speaker: nothing is silently preferred.
     */
    links: SpeakerInputSchema.shape.links.extend({ linkedin: z.url().optional() }).strict(),
    perEvent: SpeakerInputSchema.shape.perEvent,
    /** How to reach them where email does not apply (yet). */
    handles: SpeakerInputSchema.shape.handles.optional(),
    /**
     * Addresses the organiser KNOWS this person writes from: recorded as `seeded` (a claim, as opposed to an
     * `adopted` address, which is evidence). Each is checked like any speaker address (checkSpeakerAddress: valid,
     * not a reserved domain, lower-cased). Present, the list is the whole of what is seeded: an address seeded
     * earlier and no longer listed is withdrawn (an adopted one stays). Absent, seeded addresses are left as they
     * are. A seed file that holds any address must be git-ignored: the loader refuses one that is not.
     */
    emails: z.array(z.string()).optional(),
  })
  .strict();

export const SeedFileSchema = z
  .object({ speakers: z.array(SeedSpeakerSchema).min(1) })
  .strict()
  .superRefine((f, ctx) => {
    const seen = new Set<string>();
    const owners = new Map<string, string>();
    f.speakers.forEach((s, i) => {
      if (seen.has(s.handle)) {
        ctx.addIssue({
          code: 'custom',
          path: ['speakers', i, 'handle'],
          message: `duplicate handle ${s.handle}`,
        });
      }
      seen.add(s.handle);
      const mine = new Set<string>();
      (s.emails ?? []).forEach((raw, j) => {
        const c = checkSpeakerAddress(raw);
        if (!c.ok) {
          ctx.addIssue({
            code: 'custom',
            path: ['speakers', i, 'emails', j],
            message: `speaker ${s.handle}: "${raw}" is not seeded: ${c.why}`,
          });
          return;
        }
        if (mine.has(c.address)) {
          ctx.addIssue({
            code: 'custom',
            path: ['speakers', i, 'emails', j],
            message: `speaker ${s.handle}: ${c.address} is listed twice`,
          });
        }
        mine.add(c.address);
        const other = owners.get(c.address);
        if (other !== undefined && other !== s.handle) {
          ctx.addIssue({
            code: 'custom',
            path: ['speakers', i, 'emails', j],
            message: `${c.address} is seeded for both ${other} and ${s.handle}: one address, one person. Keep it on one.`,
          });
        }
        owners.set(c.address, s.handle);
      });
      const a = s.links.linkedin;
      const b = s.handles?.linkedin;
      if (a !== undefined && b !== undefined && a !== b) {
        ctx.addIssue({
          code: 'custom',
          path: ['speakers', i, 'handles', 'linkedin'],
          message: `speaker ${s.handle}: links.linkedin (${a}) and handles.linkedin (${b}) differ. The seed file's one source is links.linkedin: keep that one and delete handles.linkedin (npm run clean-speaker-seed removes it only where the two are identical).`,
        });
      }
    });
  });

export interface SeedResult {
  created: string[];
  updated: string[];
  unchanged: string[];
}

export interface SpeakerSeedResult extends SeedResult {
  /** `handle address`, per seeded address newly on a speaker. */
  addressesSeeded: string[];
  /** `handle address`, per seeded address the file no longer lists and that was removed (or kept as adopted). */
  addressesWithdrawn: string[];
  /** A seeded address that disagrees with what is stored: said, and NOT applied either way. */
  conflicts: string[];
}

export interface SeedOptions {
  /** The git-ignored check on a seed file that holds addresses (cwd, --allow-unignored). */
  guard?: GitIgnoredOptions;
  now?: Date;
}

/** The normalised addresses an entry seeds, or undefined when the entry does not mention emails. */
const seededOf = (entry: { emails?: string[] | undefined }): string[] | undefined =>
  entry.emails?.flatMap((raw) => {
    const c = checkSpeakerAddress(raw);
    return c.ok ? [c.address] : [];
  });

const sourcesOf = (s: Pick<Speaker, 'emailSources'>, address: string): SpeakerEmailSource[] =>
  (s.emailSources ?? []).filter((e) => e.address === address);

/** How another speaker holds an address, for the conflict line. */
function howHeld(owner: Speaker, address: string): string {
  const sources = sourcesOf(owner, address);
  if (sources.length === 0) return 'added before provenance was recorded';
  return sources
    .map((e) =>
      e.source === 'adopted'
        ? `adopted from message ${e.fromMessageId ?? '(unrecorded)'} on ${e.at.slice(0, 10)}`
        : `seeded on ${e.at.slice(0, 10)}`,
    )
    .join(', and ');
}

/** The speaker with this address seeded on it (added, or provenance added to an address it already had). */
function withSeeded(
  s: Speaker,
  address: string,
  at: string,
): Pick<Speaker, 'emails' | 'emailSources'> {
  const sources = s.emailSources ?? [];
  return {
    emails: s.emails.includes(address) ? s.emails : [...s.emails, address],
    emailSources: sources.some((e) => e.address === address && e.source === 'seeded')
      ? sources
      : [...sources, { address, source: 'seeded', at }],
  };
}

/** Only the two address fields, as a patch. */
const addressFields = (s: Speaker): Pick<Speaker, 'emails' | 'emailSources'> => ({
  emails: s.emails,
  emailSources: s.emailSources ?? [],
});

/** The seeded claim withdrawn: the address goes unless it was also adopted (evidence outlives the claim). */
function withoutSeeded(s: Speaker, address: string): Pick<Speaker, 'emails' | 'emailSources'> {
  const sources = (s.emailSources ?? []).filter(
    (e) => !(e.address === address && e.source === 'seeded'),
  );
  const adopted = sources.some((e) => e.address === address);
  return {
    emails: adopted ? s.emails : s.emails.filter((e) => e !== address),
    emailSources: sources,
  };
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Loads `<root>/speakers.seed.json` through the speakers repository. Idempotent by handle (a unique
 * index): an existing speaker is updated only when a seeded field changed, otherwise left alone.
 * Fails before writing anything if the corpus manifest references a handle the seed does not define.
 */
export async function seedSpeakers(
  root: string,
  speakers: SpeakersRepository,
  options: SeedOptions = {},
): Promise<SpeakerSeedResult> {
  // M8: speakers are in the ledger; every write of the seed is declared as the seed file's.
  return await declareWrite(
    { via: 'seed', source: { kind: 'seed', file: 'speakers.seed.json' } },
    () => seedSpeakersWrites(root, speakers, options),
  );
}

async function seedSpeakersWrites(
  root: string,
  speakers: SpeakersRepository,
  options: SeedOptions,
): Promise<SpeakerSeedResult> {
  const path = join(root, 'speakers.seed.json');
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
  const seed = SeedFileSchema.parse(raw);
  // Addresses are real people's: a file that holds any must be one git ignores (src/privacy/git-ignored.ts).
  if (seed.speakers.some((e) => (e.emails ?? []).length > 0)) assertGitIgnored(path, options.guard);
  const at = (options.now ?? new Date()).toISOString();
  const { manifest } = await loadCorpus(root);
  const defined = new Set(seed.speakers.map((s) => s.handle));
  const missing = [
    ...new Set(manifest.documents.flatMap((d) => (d.speaker ? [d.speaker] : []))),
  ].filter((h) => !defined.has(h));
  if (missing.length > 0) {
    throw new CorpusError(
      missing.map(
        (h) => `the manifest references speaker "${h}", which speakers.seed.json does not define`,
      ),
    );
  }

  const result: SpeakerSeedResult = {
    created: [],
    updated: [],
    unchanged: [],
    addressesSeeded: [],
    addressesWithdrawn: [],
    conflicts: [],
  };

  // First, every seeded address a file entry no longer lists is withdrawn, so an address moved from one entry to
  // another in this edit is free before it is seeded on the second.
  for (const entry of seed.speakers) {
    const wanted = seededOf(entry);
    if (wanted === undefined) continue;
    const existing = await speakers.findByHandle(entry.handle);
    if (!existing) continue;
    const gone = (existing.emailSources ?? [])
      .filter((e) => e.source === 'seeded' && !wanted.includes(e.address))
      .map((e) => e.address);
    if (gone.length === 0) continue;
    await speakers.updateWithRetry(existing._id, (sp) =>
      addressFields(gone.reduce<Speaker>((acc, a) => ({ ...acc, ...withoutSeeded(acc, a) }), sp)),
    );
    for (const a of gone) result.addressesWithdrawn.push(`${entry.handle} ${a}`);
  }

  /** The addresses this entry may seed now: each one held by ANOTHER speaker is a conflict, said and skipped. */
  const free = async (handle: string, id: string | undefined, wanted: readonly string[]) => {
    const ok: string[] = [];
    for (const a of wanted) {
      const owner = await speakers.findByEmail(a);
      if (owner && owner._id !== id) {
        result.conflicts.push(
          `${a}: the seed gives it to ${handle}, but speaker ${owner.handle ?? owner._id} (${owner.name}) already has it, ${howHeld(owner, a)}. Neither was changed: decide which person it belongs to, and remove it from the other.`,
        );
        continue;
      }
      ok.push(a);
    }
    return ok;
  };

  for (const entry of seed.speakers) {
    // links.linkedin is a way to REACH someone: it belongs in handles. (Where both are present they are
    // identical: the file schema refuses entries where they differ.)
    const { linkedin: legacyLinkedin, ...links } = entry.links;
    const routed = legacyLinkedin !== undefined && entry.handles?.linkedin === undefined;
    const s = {
      ...entry,
      links,
      ...(routed || entry.handles !== undefined
        ? { handles: { ...(routed ? { linkedin: legacyLinkedin } : {}), ...(entry.handles ?? {}) } }
        : {}),
    };
    const wanted: SpeakerInput = {
      handle: s.handle,
      name: s.name,
      topics: s.topics,
      links: s.links,
      perEvent: s.perEvent,
      emails: [],
      handles: s.handles ?? {},
      ...(s.searchSummary === undefined ? {} : { searchSummary: s.searchSummary }),
      ...(s.preferredName === undefined ? {} : { preferredName: s.preferredName }),
    };
    const seeded = seededOf(entry);
    const existing = await speakers.findByHandle(s.handle);
    if (!existing) {
      const ok = await free(s.handle, undefined, seeded ?? []);
      await speakers.insert({
        ...wanted,
        emails: ok,
        ...(ok.length > 0
          ? { emailSources: ok.map((address) => ({ address, source: 'seeded' as const, at })) }
          : {}),
      });
      for (const a of ok) result.addressesSeeded.push(`${s.handle} ${a}`);
      result.created.push(s.handle);
      continue;
    }
    // Seeded addresses: added where new, provenance added where the speaker already had it (adopted, or from
    // before provenance existed). Changed only here, never by the field update below.
    const ok = await free(s.handle, existing._id, seeded ?? []);
    const toSeed = ok.filter((a) => !sourcesOf(existing, a).some((e) => e.source === 'seeded'));
    if (toSeed.length > 0) {
      await speakers.updateWithRetry(existing._id, (sp) =>
        addressFields(
          toSeed.reduce<Speaker>((acc, a) => ({ ...acc, ...withSeeded(acc, a, at) }), sp),
        ),
      );
      for (const a of toSeed.filter((x) => !existing.emails.includes(x))) {
        result.addressesSeeded.push(`${s.handle} ${a}`);
      }
    }
    // A LinkedIn URL that only came from the legacy `links.linkedin` fills a gap and never overwrites a handle
    // somebody (a human) already has; an explicit `handles` in the seed is the author's statement and replaces.
    const fillLinkedin =
      routed && entry.handles === undefined && existing.handles.linkedin === undefined;
    const changed =
      fillLinkedin ||
      existing.name !== wanted.name ||
      !same(existing.topics, wanted.topics) ||
      !same(existing.links, wanted.links) ||
      !same(existing.perEvent, wanted.perEvent) ||
      (entry.handles !== undefined && !same(existing.handles, s.handles)) ||
      (wanted.searchSummary !== undefined && existing.searchSummary !== wanted.searchSummary) ||
      (wanted.preferredName !== undefined && existing.preferredName !== wanted.preferredName);
    if (!changed) {
      result.unchanged.push(s.handle);
      continue;
    }
    await speakers.updateWithRetry(existing._id, () => ({
      name: wanted.name,
      topics: wanted.topics,
      links: wanted.links,
      perEvent: wanted.perEvent,
      // emails are not written here: seeded ones above, adopted ones only by `inbox link --adopt-address`
      ...(entry.handles !== undefined
        ? { handles: s.handles ?? {} }
        : fillLinkedin
          ? { handles: { ...existing.handles, linkedin: legacyLinkedin } }
          : {}),
      ...(wanted.searchSummary === undefined ? {} : { searchSummary: wanted.searchSummary }),
      ...(wanted.preferredName === undefined ? {} : { preferredName: wanted.preferredName }),
    }));
    result.updated.push(s.handle);
  }
  return result;
}
