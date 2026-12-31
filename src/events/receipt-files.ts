import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { ExpenseLine } from '../domain/event.schema.js';
import { isSettled, type Proposal } from '../domain/proposal.schema.js';
import { receiptPinsPath } from './material.js';
import type { ReceiptsState } from './readiness.js';
import { STAGING } from './staging.js';

/**
 * The files of an event's receipts folder: the pins of their descriptions, the receipts no line points to, and the
 * one check that a path the record holds lies inside the event's own folder. Moved out of the CLI (M5) so the
 * proposal service and the page use the same functions.
 */

export const sha256 = (file: string): string =>
  createHash('sha256').update(readFileSync(file)).digest('hex');

/** The tool's own files in the receipts folder: never receipts. */
const TOOL_FILE = /^(?:draft(?:\.accepted-.+)?|descriptions)\.json$/;

/** The event's folder, without creating it: undefined when it does not exist. */
function eventFolder(eventId: string, root: string): string | undefined {
  const dir = join(root, 'private', 'events', eventId);
  return existsSync(dir) ? realpathSync(dir) : undefined;
}

/**
 * A repository-relative path the record holds, resolved, if and only if it is a regular file inside the event's own
 * folder (symlinks followed first, so one pointing out is refused). Undefined otherwise: the caller says so.
 */
export function insideEventFolder(eventId: string, path: string, root: string): string | undefined {
  const folder = eventFolder(eventId, root);
  if (!folder) return undefined;
  const abs = resolve(root, path);
  if (!existsSync(abs)) return undefined;
  const real = realpathSync(abs);
  if (!real.startsWith(folder + sep)) return undefined;
  return lstatSync(real).isFile() ? real : undefined;
}

/** Whether a receipts draft is written and not yet accepted: what readiness asks of this folder. */
export const receiptsState = (eventId: string, root: string): ReceiptsState => ({
  draftPending: existsSync(join(root, 'private', 'events', eventId, 'receipts', 'draft.json')),
});

/**
 * The receipt files kept for the event that no line points to, repository-relative and sorted. Read-only: a missing
 * folder is an empty list, never created.
 */
export function orphanReceipts(
  eventId: string,
  lines: readonly ExpenseLine[],
  root: string | undefined,
): string[] {
  const base = root ?? process.cwd();
  const dir = join(base, 'private', 'events', eventId, 'receipts');
  if (!existsSync(dir)) return [];
  const used = new Set(lines.flatMap((l) => (l.receipt ? [resolve(base, l.receipt.path)] : [])));
  return readdirSync(dir)
    .filter((n) => !n.startsWith('.') && !TOOL_FILE.test(n))
    .map((n) => join(dir, n))
    .filter((p) => lstatSync(p).isFile() && !used.has(p))
    .map((p) => relative(base, p).split(sep).join('/'))
    .sort();
}

/** Where receipts wait before an event is known (M7): private/events/_inbox/. */
const INBOX_DIR = STAGING.receipt.dir;

/** A receipt proposal's file, and whether the proposal is still open (in the queue). */
export interface InboxOwner {
  file: string;
  eventId?: string;
  open: boolean;
}

/** An orphan receipt: where it lies, and for an inbox one, whether a cancelled or failed proposal named the event. */
export interface Orphan {
  path: string;
  where: 'event_folder' | 'inbox' | 'inbox_no_event';
}

/**
 * Receipts in private/events/_inbox/ that no open proposal holds: cancelled, failed, or never given a proposal. Each
 * carries the event its proposal named, if any. Read-only, sorted.
 */
function inboxOrphans(
  owners: readonly InboxOwner[],
  root: string | undefined,
): { path: string; eventId?: string }[] {
  const base = root ?? process.cwd();
  const dir = join(base, INBOX_DIR);
  if (!existsSync(dir)) return [];
  const byFile = new Map(owners.map((o) => [resolve(base, o.file), o]));
  return readdirSync(dir)
    .filter((n) => !n.startsWith('.'))
    .map((n) => join(dir, n))
    .filter((p) => lstatSync(p).isFile() && byFile.get(p)?.open !== true)
    .map((p) => {
      const eventId = byFile.get(p)?.eventId;
      return { path: relative(base, p).split(sep).join('/'), ...(eventId ? { eventId } : {}) };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Every receipt the record does not hold for this event: its own folder's orphans, then the inbox receipts a cancelled
 * or failed proposal named it for, then the inbox receipts no event was ever named for (shown with every event, so
 * none is lost).
 */
export function allOrphans(
  eventId: string,
  lines: readonly ExpenseLine[],
  owners: readonly InboxOwner[],
  root: string | undefined,
): Orphan[] {
  const inbox = inboxOrphans(owners, root);
  return [
    ...orphanReceipts(eventId, lines, root).map((path) => ({
      path,
      where: 'event_folder' as const,
    })),
    ...inbox
      .filter((o) => o.eventId === eventId)
      .map((o) => ({ path: o.path, where: 'inbox' as const })),
    ...inbox
      .filter((o) => o.eventId === undefined)
      .map((o) => ({ path: o.path, where: 'inbox_no_event' as const })),
  ];
}

/** An orphan from {@link allOrphans}, resolved only inside its own folder: the event's, or the inbox. */
export function servableOrphan(eventId: string, o: Orphan, root: string): string | undefined {
  if (o.where === 'event_folder') return insideEventFolder(eventId, o.path, root);
  const dir = join(root, INBOX_DIR);
  const abs = resolve(root, o.path);
  if (!existsSync(dir) || !existsSync(abs)) return undefined;
  const real = realpathSync(abs);
  return real.startsWith(realpathSync(dir) + sep) && lstatSync(real).isFile() ? real : undefined;
}

/** The inbox owners from a list of proposals: receipt proposals only. */
export function inboxOwners(proposals: readonly Proposal[]): InboxOwner[] {
  return proposals.flatMap((p) =>
    p.payload.kind === 'receipt'
      ? [
          {
            file: p.payload.file,
            open: !isSettled(p),
            ...(p.eventId ? { eventId: p.eventId } : {}),
          },
        ]
      : [],
  );
}

/** Descriptions pinned to a receipt file's bytes (sha256). */
export interface DescriptionPins {
  get(hash: string): string | undefined;
  set(hash: string, description: string): void;
}

/** The pins of one event, kept in its receipts folder; written on every new pin. */
export function filePins(eventId: string, root: string | undefined): DescriptionPins {
  const at = receiptPinsPath(eventId, root ? { root } : {});
  const all: Record<string, { description: string; pinnedAt: string }> = existsSync(at.abs)
    ? (JSON.parse(readFileSync(at.abs, 'utf8')) as Record<
        string,
        { description: string; pinnedAt: string }
      >)
    : {};
  return {
    get: (h) => all[h]?.description,
    set: (h, description) => {
      all[h] = { description, pinnedAt: new Date().toISOString() };
      writeFileSync(at.abs, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    },
  };
}

/** A stored receipt's hash, when the file is there. */
export function storedHash(path: string, root: string | undefined): string | undefined {
  const abs = resolve(root ?? process.cwd(), path);
  return existsSync(abs) ? sha256(abs) : undefined;
}

/** The receipt's issuer as printed: a ride line shows its platform on the form and keeps the issuer here. */
export const issuer = (l: ExpenseLine): string => l.receipt?.merchant ?? l.merchant;
