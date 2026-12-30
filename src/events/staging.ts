import { createHash } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { newEntityId } from '../domain/common.js';
import { correctionOf } from '../domain/organisation-logo.js';
import { isSettled, PROPOSAL_LIFETIME_MS, type Proposal } from '../domain/proposal.schema.js';
import { assertGitIgnored } from '../privacy/git-ignored.js';

/**
 * Staged files: what the organiser sent, on its way to the record. A receipt, a speaker's photo and an organisation's
 * logo wait here for their proposal's answer, each in its own folder, under ONE set of rules (docs/intake.md, "Staged files"):
 *
 *  - written: the file MOVES to where the record keeps it, so nothing is left behind;
 *  - never written: a photo or a logo is removed `keepDays` after its proposal could last use it; a receipt never is;
 *  - every removal is logged first, so a path a proposal still holds says what became of its file.
 *
 * This is the only module that removes a file the organiser sent (test/unit/no-delete.test.ts). It removes from the
 * staging folders and nowhere else.
 */

export const STAGED_KINDS = ['receipt', 'photo', 'logo'] as const;
export type StagedKind = (typeof STAGED_KINDS)[number];

export const STAGING: Record<StagedKind, { dir: string; keepDays: number | 'always' }> = {
  // Never by age: an expense line needs its receipt, and one not written yet may still become a line.
  receipt: { dir: 'private/events/_inbox', keepDays: 'always' },
  photo: { dir: 'private/events/_photos', keepDays: 30 },
  logo: { dir: 'private/organisations/_incoming', keepDays: 30 },
};

/** One line per removal: {@link Removal}. Kept, so a removal can be explained for as long as a proposal names the file. */
export const REMOVED_LOG = 'private/staging-removed.jsonl';

interface Removal {
  path: string;
  removedAt: string;
  why: string;
}

const DAY_MS = 86_400_000;
const rel = (root: string, abs: string): string => relative(root, abs).split(sep).join('/');
const day = (at: Date | string): string => new Date(at).toISOString().slice(0, 10);
const hash = (abs: string): string => createHash('sha256').update(readFileSync(abs)).digest('hex');

// ---- in, and on to the record ------------------------------------------------------------------------------------

/**
 * Keeps the bytes until their proposal is answered, through the write guard. Returns the repository-relative path. The
 * name is the proposal's id, or a new one when there is no proposal yet: two proposals never share a file.
 */
export function stageFile(
  kind: StagedKind,
  bytes: Buffer,
  ext: string,
  opts: { root: string; proposalId?: string },
): string {
  const dir = join(opts.root, STAGING[kind].dir);
  assertGitIgnored(dir, { cwd: opts.root, directory: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const abs = join(dir, `${opts.proposalId ?? newEntityId()}.${ext}`);
  writeFileSync(abs, bytes, { mode: 0o600, flag: 'wx' });
  return rel(opts.root, abs);
}

/** The kind of staged file a path names, whether or not the file is there; undefined for any other path. */
function stagedKind(path: string, root: string): StagedKind | undefined {
  const at = rel(root, resolve(root, path));
  return STAGED_KINDS.find((k) => at.startsWith(`${STAGING[k].dir}/`));
}

/**
 * Puts a file where the record keeps it: a staged one is moved, any other (the organiser's own, or one the record
 * already holds) is copied. Returns what puts a moved one back, for when the record is then not written.
 */
export function takeFile(from: string, to: string, root: string): () => void {
  if (!stagedKind(from, root)) {
    copyFileSync(from, to);
    return () => undefined;
  }
  renameSync(from, to);
  return () => {
    renameSync(to, from);
  };
}

// ---- a file that is not there --------------------------------------------------------------------------------------

const removals = (root: string): Removal[] => {
  const log = join(root, REMOVED_LOG);
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Removal);
};

/**
 * Why a staged file is not there, in words: removed by the policy, and when, or gone some other way. Undefined when it
 * is there, or when the path was never a staged one.
 */
export function whyGone(path: string, root: string): string | undefined {
  const abs = resolve(root, path);
  if (existsSync(abs) || !stagedKind(abs, root)) return undefined;
  const at = rel(root, abs);
  const r = removals(root).findLast((x) => x.path === at);
  return r
    ? `${at} was removed on ${day(r.removedAt)} by the staging policy: ${r.why}`
    : `${at} is gone, and the staging policy did not remove it: it was moved or deleted some other way`;
}

// ---- what is staged, and until when --------------------------------------------------------------------------------

export interface StagedFile {
  kind: StagedKind;
  /** Repository-relative. */
  path: string;
  bytes: number;
  /** Why it is here, in words. */
  why: string;
  /** When the next daily run may remove it; absent while it waits for an answer, and always for a receipt. */
  removeFrom?: Date;
}

const filesOf = (p: Proposal): string[] => {
  switch (p.payload.kind) {
    case 'receipt':
      return [p.payload.file];
    case 'note':
      return p.payload.photo ? [p.payload.photo] : [];
    case 'logo':
      return [p.payload.file, ...(p.payload.original ? [p.payload.original] : [])];
    case 'mail':
      return [];
  }
};

/** When a proposal's buttons stop working. */
const lapsesAt = (p: Proposal): number =>
  new Date(p.payload.receivedAt).getTime() + PROPOSAL_LIFETIME_MS;

/** Whether an answer can still use its files: open, or a saved logo whose background one tap still corrects. */
function inUse(p: Proposal, now: Date): boolean {
  if (p.state === 'writing') return true;
  if (now.getTime() > lapsesAt(p)) return false;
  return (
    !isSettled(p) ||
    (p.state === 'written' && p.payload.kind === 'logo' && !!correctionOf(p.payload))
  );
}

/** Since when nothing can use its files. */
const unusedSince = (p: Proposal): number =>
  isSettled(p) ? new Date(p.updatedAt).getTime() : lapsesAt(p);

/** A byte-identical copy of a staged file in the folder its written proposal stores into. */
function storedCopy(abs: string, p: Proposal, root: string): string | undefined {
  const dir =
    p.payload.kind === 'logo' && p.payload.organisationId
      ? join(root, 'private', 'organisations', p.payload.organisationId)
      : p.payload.kind === 'note' && p.eventId
        ? join(root, 'private', 'events', p.eventId, 'photos')
        : undefined;
  if (p.state !== 'written' || !dir || !existsSync(dir)) return undefined;
  const size = statSync(abs).size;
  const copy = readdirSync(dir)
    .map((n) => join(dir, n))
    .find((f) => {
      const st = lstatSync(f);
      return st.isFile() && st.size === size && hash(f) === hash(abs);
    });
  return copy && rel(root, copy);
}

/** Every staged file, oldest folder order kept: what holds it, and from when it may be removed. Reads only. */
export function stagedFiles(
  proposals: readonly Proposal[],
  opts: { root: string; now: Date },
): StagedFile[] {
  const { root, now } = opts;
  return STAGED_KINDS.flatMap((kind) => {
    const { dir, keepDays } = STAGING[kind];
    if (!existsSync(join(root, dir))) return [];
    return readdirSync(join(root, dir))
      .filter((n) => !n.startsWith('.'))
      .sort()
      .flatMap((name): StagedFile[] => {
        const path = `${dir}/${name}`;
        const st = lstatSync(join(root, path));
        if (!st.isFile()) return [];
        const file = { kind, path, bytes: st.size };
        // By its path; or by its name, for one whose proposal was stopped before it held the path.
        const owners = proposals.filter(
          (p) => filesOf(p).includes(path) || name.startsWith(`${p._id}.`),
        );
        if (owners.some((p) => inUse(p, now)))
          return [{ ...file, why: 'its proposal can still use it' }];
        const last = owners.toSorted((a, b) => unusedSince(b) - unusedSince(a))[0];
        const since = last ? unusedSince(last) : st.mtimeMs;
        const what = !last
          ? 'no proposal names it'
          : isSettled(last)
            ? `its proposal was ${last.state}`
            : 'its proposal was never answered';
        if (keepDays === 'always')
          return [{ ...file, why: `${what}, ${day(new Date(since))}; receipts are never removed` }];
        // Written, and the record has the same bytes: this is a second copy, not the only one.
        const copy = last && storedCopy(join(root, path), last, root);
        if (copy)
          return [
            {
              ...file,
              why: `its proposal was written, and ${copy} is the same file`,
              removeFrom: now,
            },
          ];
        return [
          {
            ...file,
            why: `${what}, ${day(new Date(since))}`,
            removeFrom: new Date(since + keepDays * DAY_MS),
          },
        ];
      });
  });
}

const megabytes = (bytes: number): string =>
  bytes < 100_000 ? `${String(Math.ceil(bytes / 1000))} kB` : `${(bytes / 1e6).toFixed(1)} MB`;
const total = (files: readonly StagedFile[]): string =>
  `${String(files.length)}${files.length > 0 ? `, ${megabytes(files.reduce((n, f) => n + f.bytes, 0))}` : ''}`;

/** For `events -- unreferenced`. */
export function renderStaged(files: readonly StagedFile[], now: Date): string[] {
  return [
    `Staged files, sent and not on the record (${total(files)}):`,
    ...files.map((f) => {
      const until = !f.removeFrom
        ? 'kept'
        : f.removeFrom <= now
          ? 'removed by the next daily run'
          : `removed after ${day(f.removeFrom)}`;
      return `  ${f.kind.padEnd(7)}  ${megabytes(f.bytes).padStart(7)}  ${f.path}  (${f.why}; ${until})`;
    }),
  ];
}

/** The daily run's step: removes what is due, each one logged before it goes. Returns the lines of its report. */
export function sweepStaged(
  proposals: readonly Proposal[],
  opts: { root: string; now: Date },
): { lines: string[]; removed: StagedFile[] } {
  const { root, now } = opts;
  const files = stagedFiles(proposals, opts);
  const due = files.filter((f) => f.removeFrom && f.removeFrom <= now);
  if (due.length > 0) assertGitIgnored(join(root, REMOVED_LOG), { cwd: root });
  for (const f of due) {
    const entry: Removal = { path: f.path, removedAt: now.toISOString(), why: f.why };
    appendFileSync(join(root, REMOVED_LOG), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    rmSync(join(root, f.path));
  }
  const kept = files.filter((f) => !due.includes(f));
  return {
    lines: [
      ...(due.length > 0 ? [`Removed (${total(due)}):`] : ['Nothing to remove.']),
      ...due.map((f) => `  ${f.path}: ${f.why}`),
      `Still staged: ${total(kept)} (npm run events -- unreferenced names them).`,
    ],
    removed: due,
  };
}
