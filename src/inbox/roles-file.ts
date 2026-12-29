import { z } from 'zod';
import { CONTACT_ROLES, type ContactRole } from '../domain/inbox.schema.js';

/**
 * The roles FILE: `{"address": "role", ...}`, what `inbox import-roles` reads and `inbox export-roles` writes. Roles
 * live in the database; a file is produced on demand (export) and is never kept in sync by hand. An import is
 * planned first and shown as a diff, and never silently changes a role that is already stored.
 */
export const RolesFileSchema = z.record(z.string(), z.enum(CONTACT_ROLES));
export type RolesFile = z.infer<typeof RolesFileSchema>;

/** Where `inbox export-roles` writes by default: under the one private root (the file holds addresses). */
export const DEFAULT_ROLES_EXPORT = 'private/inbox/roles.json';

export interface RoleImportPlan {
  /** No contact yet, or a contact with no role: the role would be set. */
  added: { address: string; role: ContactRole }[];
  /** A stored role that would CHANGE (only with --write --overwrite). */
  changed: { address: string; from: ContactRole; to: ContactRole }[];
  unchanged: string[];
}

export const normaliseAddress = (a: string): string => a.trim().toLowerCase();

/** The diff between a file and the stored roles. Pure: nothing is read or written here. */
export function planRoleImport(
  file: RolesFile,
  stored: ReadonlyMap<string, ContactRole | undefined>,
): RoleImportPlan {
  const plan: RoleImportPlan = { added: [], changed: [], unchanged: [] };
  for (const [raw, role] of Object.entries(file)) {
    const address = normaliseAddress(raw);
    const current = stored.get(address);
    if (current === undefined) plan.added.push({ address, role });
    else if (current === role) plan.unchanged.push(address);
    else plan.changed.push({ address, from: current, to: role });
  }
  const byAddress = (a: { address: string }, b: { address: string }) =>
    a.address.localeCompare(b.address);
  plan.added.sort(byAddress);
  plan.changed.sort(byAddress);
  plan.unchanged.sort();
  return plan;
}

/** The stored roles as a file: every contact with a role, sorted by address, two-space JSON, one trailing newline. */
export function renderRolesFile(roles: ReadonlyMap<string, ContactRole>): string {
  const sorted = Object.fromEntries([...roles].sort(([a], [b]) => a.localeCompare(b)));
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

/** What `import-roles` prints: the diff, then what was (or would be) written and what was skipped. */
export function formatRoleImport(
  plan: RoleImportPlan,
  outcome: { write: boolean; overwrite: boolean; written: number; skippedChanges: number },
): string[] {
  const lines = [
    outcome.write
      ? `WRITTEN: ${String(outcome.written)} role(s).`
      : 'DRY RUN: nothing written (--write to apply; changing a stored role also needs --overwrite).',
    `  added (role set where none was): ${String(plan.added.length)}`,
    ...plan.added.map((a) => `    + ${a.address}: ${a.role}`),
    `  would CHANGE a stored role:      ${String(plan.changed.length)}`,
    ...plan.changed.map((c) => `    ~ ${c.address}: ${c.from} -> ${c.to}`),
    `  unchanged:                       ${String(plan.unchanged.length)}`,
  ];
  if (outcome.write && outcome.skippedChanges > 0)
    lines.push(
      `SKIPPED ${String(outcome.skippedChanges)} change(s) to a stored role (listed above with ~): pass --overwrite to apply them.`,
    );
  return lines;
}
