import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { findBankDetails } from '../privacy/bank-details.js';

/**
 * M7: where every value in the record came from, recorded AT WRITE TIME by the repository, never inferred afterwards.
 *
 * Every write to an event or an organisation runs inside a declaration (`declareWrite`) that says what it is and
 * where its values come from. The declaration does not have to be a human one: a hand-run command declares the command
 * as typed, the importer declares the document, the planner declares the brief, a note's Write declares the note, field
 * by field. A write with NO declaration is refused (`UndeclaredWriteError`) and writes nothing, so no write path can
 * appear without saying where its values come from.
 *
 * The repository diffs the document before and after and appends one ledger entry (`record_changes`) per write, one
 * change per changed leaf path, each with its source. History is never reconstructed by matching values: what was
 * written before this existed shows "no source".
 */

const noBankDetail = (v: string): boolean => findBankDetails(v).length === 0;
const text = z.string().trim().min(1).refine(noBankDetail, 'a bank detail is never stored');

export const WriteSourceSchema = z.discriminatedUnion('kind', [
  /** A note, written on Telegram or on the page, and the span of it this value came from. */
  z
    .object({
      kind: z.literal('note'),
      proposalId: z.string(),
      quote: text,
      surface: z.enum(['telegram', 'web']),
      /** When the note was written, for display. */
      writtenAt: z.string().optional(),
    })
    .strict(),
  /** M6 records: a Telegram note by its telegram_notes id. Read as they are, never written by M7. */
  z.object({ kind: z.literal('telegram'), noteId: z.string(), quote: text }).strict(),
  /** A linked mail message and the sentence that states the value. */
  z.object({ kind: z.literal('mail'), messageId: z.string(), quote: text }).strict(),
  /** A receipt: the file, under the event's own folder. */
  z.object({ kind: z.literal('receipt'), path: text, proposalId: z.string().optional() }).strict(),
  /** Text the organiser pasted into `event intake`, and the span of it. */
  z.object({ kind: z.literal('paste'), quote: text }).strict(),
  /** A command the organiser ran by hand, as typed. */
  z.object({ kind: z.literal('typed'), command: text }).strict(),
  /** `event import`: the document, and the paragraph and line the value was read from. */
  z
    .object({
      kind: z.literal('import'),
      file: text,
      paragraph: z.number().int().nonnegative().optional(),
      line: text.optional(),
    })
    .strict(),
  /** The planner's brief (an estimate). */
  z.object({ kind: z.literal('planner_brief') }).strict(),
  /** An agent's own write (the speakers pipeline, the inbox linker), by name. */
  z.object({ kind: z.literal('agent'), name: text }).strict(),
  /** A seed file. */
  z.object({ kind: z.literal('seed'), file: text }).strict(),
]);
export type WriteSource = z.infer<typeof WriteSourceSchema>;

export const WRITE_VIAS = [
  'note',
  /** M9: a mail proposal's Write, each path declared with its message and sentence. */
  'mail',
  'receipt',
  'typed',
  'import',
  'planner',
  'agent',
  'seed',
  'migration',
] as const;
export type WriteVia = (typeof WRITE_VIAS)[number];

export interface WriteDeclaration {
  via: WriteVia;
  /** The source of every changed path not named in `byPath`. */
  source?: WriteSource;
  /**
   * Sources by path prefix: `capacity` covers `capacity.value`; the longest matching prefix wins. A path covered by
   * neither this nor `source` refuses the write.
   */
  byPath?: Readonly<Record<string, WriteSource>>;
  /** The proposal this write settles, when it is one. */
  proposalId?: string;
}

export class UndeclaredWriteError extends Error {
  constructor(what: string) {
    super(
      `${what}: refused, nothing written. Every write to the record declares where its values come from (declareWrite).`,
    );
    this.name = 'UndeclaredWriteError';
  }
}

const store = new AsyncLocalStorage<WriteDeclaration>();

/** Runs `fn` with `decl` as the declaration of every record write inside it. An inner declaration replaces an outer. */
export function declareWrite<T>(decl: WriteDeclaration, fn: () => Promise<T>): Promise<T> {
  try {
    if (decl.source) WriteSourceSchema.parse(decl.source);
    for (const s of Object.values(decl.byPath ?? {})) WriteSourceSchema.parse(s);
  } catch (err) {
    // A source that cannot be stored (a bank detail in a quoted span): refused before anything is written.
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
  return store.run(decl, fn);
}

export function currentDeclaration(): WriteDeclaration | undefined {
  return store.getStore();
}

export function requireDeclaration(what: string): WriteDeclaration {
  const d = store.getStore();
  if (!d) throw new UndeclaredWriteError(what);
  return d;
}

// ---- the diff ------------------------------------------------------------------------------------

const META = new Set(['_id', 'version', 'createdAt', 'updatedAt']);

const CO_HOSTS = 'coHostOrganisationIds';
export const coHostPath = (organisationId: string): string =>
  `${CO_HOSTS}.${organisationId.toLowerCase()}`;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The record as leaf paths. Objects are walked; an array of objects is walked by position (`expenses.2.merchant`),
 * except an event's talks, walked by speaker (`speakers.<speakerId>.title`), so adding a talk does not move the others'
 * sources; and its co-hosts, each its own leaf by id (`coHostOrganisationIds.<id>`), so each keeps the reason it was
 * added. Any other array of plain values (aliases, reasons) is one leaf.
 */
export function leaves(value: unknown, prefix = ''): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const walk = (v: unknown, path: string, top: boolean): void => {
    if (isPlainObject(v)) {
      for (const [k, x] of Object.entries(v)) {
        if (top && META.has(k)) continue;
        if (x === undefined) continue;
        walk(x, path ? `${path}.${k}` : k, false);
      }
      return;
    }
    if (path === CO_HOSTS && Array.isArray(v)) {
      for (const id of v) if (typeof id === 'string') out.set(coHostPath(id), id);
      return;
    }
    if (Array.isArray(v) && v.some(isPlainObject)) {
      v.forEach((x, i) => {
        const key =
          path === 'speakers' && isPlainObject(x) && typeof x['speakerId'] === 'string'
            ? x['speakerId'].toLowerCase()
            : String(i);
        walk(x, `${path}.${key}`, false);
      });
      return;
    }
    out.set(path, v);
  };
  walk(value, prefix, true);
  return out;
}

/**
 * Entries written before 30 Dec 2026 hold the co-hosts as one list, before and after. Read as what each did: the
 * co-hosts it added and the ones it took off, by id. One it only kept is not its doing, so it is no source for it.
 */
export function perCoHost<T extends LeafChange>(changes: readonly T[]): T[] {
  const ids = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  return changes.flatMap((c) => {
    if (c.path !== CO_HOSTS) return [c];
    const { before, after, ...rest } = c;
    const had = ids(before);
    const has = ids(after);
    return [
      ...has
        .filter((id) => !had.includes(id))
        .map((id) => ({ ...rest, path: coHostPath(id), after: id })),
      ...had
        .filter((id) => !has.includes(id))
        .map((id) => ({ ...rest, path: coHostPath(id), before: id })),
    ] as unknown as T[];
  });
}

export interface LeafChange {
  path: string;
  before?: unknown;
  after?: unknown;
}

export function diffLeaves(before: unknown, after: unknown): LeafChange[] {
  const a = leaves(before ?? {});
  const b = leaves(after ?? {});
  const out: LeafChange[] = [];
  for (const path of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(path);
    const y = b.get(path);
    if (isDeepStrictEqual(x, y)) continue;
    out.push({
      path,
      ...(x !== undefined ? { before: x } : {}),
      ...(y !== undefined ? { after: y } : {}),
    });
  }
  return out.sort((p, q) => p.path.localeCompare(q.path));
}

/** The declared source of one path: the longest `byPath` prefix that covers it, else the default. */
export function sourceFor(decl: WriteDeclaration, path: string): WriteSource | undefined {
  let best: { len: number; s: WriteSource } | undefined;
  for (const [p, s] of Object.entries(decl.byPath ?? {})) {
    const covers = path === p || path.startsWith(`${p}.`);
    if (covers && (!best || p.length > best.len)) best = { len: p.length, s };
  }
  return best?.s ?? decl.source;
}

/** A command line as typed: `npm run event -- set <id> --field capacity --value 60`. */
export function typedCommand(argv: readonly string[] = process.argv): string {
  const script = (argv[1] ?? '').replace(/^.*\//, '').replace(/\.js$/, '');
  const quote = (a: string): string => (/^[\w./:@=,+-]+$/.test(a) ? a : JSON.stringify(a));
  const args = argv.slice(2).map(quote).join(' ');
  return `npm run ${script}${args ? ` -- ${args}` : ''}`;
}
