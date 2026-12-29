import { describe, expect, it } from 'vitest';
import { CONTACT_ROLES, type ContactRole } from '../../src/domain/inbox.schema.js';
import {
  RolesFileSchema,
  formatRoleImport,
  planRoleImport,
  renderRolesFile,
} from '../../src/inbox/roles-file.js';
import { FakeGmail } from '../support/fake-gmail.js';
import { buildInboxHarness } from '../support/inbox-harness.js';

// Fictional addresses only.
const addr = (i: number) => `sender${String(i).padStart(2, '0')}@roles.invalid`;

async function withStoredRoles(roles: Record<string, ContactRole>) {
  const h = buildInboxHarness({ gmail: FakeGmail.empty() });
  for (const [a, r] of Object.entries(roles)) await h.service.setContactRole(a, r, 'test');
  return h;
}
const stored = async (h: Awaited<ReturnType<typeof withStoredRoles>>) =>
  Object.fromEntries(
    [...(await h.service.storedRoles())].filter(([, r]) => r !== undefined),
  ) as Record<string, ContactRole>;

describe('inbox import-roles never silently changes a stored role', () => {
  it('a file that only ADDS: the dry run lists them and writes nothing; --write adds them; a second run is unchanged', async () => {
    const h = await withStoredRoles({ [addr(1)]: 'venue' });
    const file = { [addr(1)]: 'venue', [addr(2)]: 'platform', [addr(3)]: 'noise' } as const;

    const dry = await h.service.importRoles(file, { write: false, overwrite: false, by: 'me' });
    expect(dry.plan).toEqual({
      added: [
        { address: addr(2), role: 'platform' },
        { address: addr(3), role: 'noise' },
      ],
      changed: [],
      unchanged: [addr(1)],
    });
    expect(dry.written).toBe(0);
    expect(await stored(h)).toEqual({ [addr(1)]: 'venue' });

    const wrote = await h.service.importRoles(file, { write: true, overwrite: false, by: 'me' });
    expect(wrote).toMatchObject({ written: 2, skippedChanges: 0 });
    expect(await stored(h)).toEqual(file);
    const again = await h.service.importRoles(file, { write: true, overwrite: false, by: 'me' });
    expect(again.plan).toMatchObject({ added: [], changed: [] });
    expect(again.written).toBe(0);
  });

  it('a file that CHANGES 17 of 37 stored roles: dry run shows old -> new; --write skips them; --overwrite applies them', async () => {
    const current: Record<string, ContactRole> = {};
    for (let i = 0; i < 37; i++) current[addr(i)] = 'platform';
    const h = await withStoredRoles(current);
    const file: Record<string, ContactRole> = { ...current };
    for (let i = 0; i < 17; i++) file[addr(i)] = 'noise';

    const dry = await h.service.importRoles(file, { write: false, overwrite: false, by: 'me' });
    expect(dry.plan.added).toEqual([]);
    expect(dry.plan.changed).toHaveLength(17);
    expect(dry.plan.changed[0]).toEqual({ address: addr(0), from: 'platform', to: 'noise' });
    expect(dry.plan.unchanged).toHaveLength(20);
    const printed = formatRoleImport(dry.plan, { write: false, overwrite: false, ...dry }).join(
      '\n',
    );
    expect(printed).toMatch(/^DRY RUN: nothing written/);
    expect(printed).toContain(`~ ${addr(0)}: platform -> noise`);
    expect(await stored(h)).toEqual(current);

    const noOverwrite = await h.service.importRoles(file, {
      write: true,
      overwrite: false,
      by: 'me',
    });
    expect(noOverwrite).toMatchObject({ written: 0, skippedChanges: 17 });
    expect(await stored(h)).toEqual(current); // not one stored role changed
    expect(
      formatRoleImport(noOverwrite.plan, { write: true, overwrite: false, ...noOverwrite }).join(
        '\n',
      ),
    ).toContain('SKIPPED 17 change(s) to a stored role');

    const overwrite = await h.service.importRoles(file, { write: true, overwrite: true, by: 'me' });
    expect(overwrite).toMatchObject({ written: 17, skippedChanges: 0 });
    expect(await stored(h)).toEqual(file);
  });

  it('addresses are compared normalised (case and surrounding space)', () => {
    const plan = planRoleImport(
      { ' Sender01@Roles.INVALID ': 'venue' },
      new Map([[addr(1), 'venue']]),
    );
    expect(plan).toEqual({ added: [], changed: [], unchanged: [addr(1)] });
  });
});

describe('inbox export-roles: the stored roles as a file import-roles reads', () => {
  it('sorted by address, two-space JSON, one newline; importing it back changes nothing', async () => {
    const h = await withStoredRoles({ [addr(2)]: 'noise', [addr(1)]: 'venue' });
    const text = await h.service.exportRoles();
    expect(text).toBe(`{\n  "${addr(1)}": "venue",\n  "${addr(2)}": "noise"\n}\n`);
    const file = RolesFileSchema.parse(JSON.parse(text));
    const back = await h.service.importRoles(file, { write: false, overwrite: false, by: 'me' });
    expect(back.plan).toMatchObject({ added: [], changed: [] });
    expect(back.plan.unchanged).toHaveLength(2);
  });

  it('renders every role the schema allows', () => {
    const all = new Map(CONTACT_ROLES.map((r, i) => [addr(i), r]));
    expect(RolesFileSchema.parse(JSON.parse(renderRolesFile(all)))).toEqual(
      Object.fromEntries(all),
    );
  });
});
