import { describe, expect, it } from 'vitest';
import { formatRolelessSenders } from '../../src/inbox/role-proposals.js';
import { FakeGmail, type FixtureMessage } from '../support/fake-gmail.js';
import { buildInboxHarness } from '../support/inbox-harness.js';

const NOW = new Date('2026-11-01T12:00:00.000Z');

const mail = (id: string, thread: string, from: string, day = 1): FixtureMessage => ({
  id,
  threadId: thread,
  labels: ['Label_1'],
  receivedAt: `2026-10-${String(day).padStart(2, '0')}T09:00:00.000Z`,
  from,
  to: 'organiser@mug.invalid',
  subject: `subject ${id}`,
  messageId: `<${id}@mail.invalid>`,
  body: `Body of ${id}`,
  attachments: [],
});

async function polled(...messages: FixtureMessage[]) {
  const gmail = FakeGmail.empty();
  for (const m of messages) gmail.receive(m);
  const h = buildInboxHarness({
    gmail,
    config: {
      ownAddresses: ['organiser@mug.invalid'],
      documentShareSenders: ['drive-shares-dm-noreply@google.com'],
    },
  });
  await h.service.poll({ now: NOW });
  return h;
}

const only = async (h: Awaited<ReturnType<typeof polled>>, address: string) =>
  (await h.service.rolelessSenders()).find((s) => s.address === address);

describe('senders with no role', () => {
  it('are listed newest first with counts and the latest subject; nothing is written', async () => {
    const h = await polled(
      mail('a1', 't1', 'Ann <ann@one.invalid>', 1),
      mail('a2', 't2', 'Ann <ann@one.invalid>', 5),
      mail('b1', 't3', 'Bo <bo@two.invalid>', 3),
    );
    const before = (await h.repos.contacts.findMany({ limit: 50 })).items;
    const senders = await h.service.rolelessSenders();
    expect(senders.map((s) => [s.address, s.messages, s.latestSubject, s.proposal])).toEqual([
      ['ann@one.invalid', 2, 'subject a2', undefined],
      ['bo@two.invalid', 1, 'subject b1', undefined],
    ]);
    expect((await h.repos.contacts.findMany({ limit: 50 })).items).toEqual(before);
    expect(formatRolelessSenders(senders).join('\n')).toContain(
      '2 sender(s) with no role. Assign one: npm run inbox -- set-role <address> <role>',
    );
  });

  it('says so in one line when there is nothing to assign', () => {
    expect(formatRolelessSenders([])).toEqual(['Senders with no role: none, nothing to assign.']);
  });

  it('proposes from the company in the thread, only when EVERY other participant has the role', async () => {
    const h = await polled(
      mail('v1', 't1', 'Eco <eco@venue.invalid>'),
      mail('i1', 't1', 'IT <it@other.invalid>', 2),
    );
    expect((await only(h, 'it@other.invalid'))?.proposal).toBeUndefined();
    await h.service.setContactRole('eco@venue.invalid', 'venue', 'test');
    const it = await only(h, 'it@other.invalid');
    expect(it?.proposal).toBe('venue');
    expect(it?.evidence.map((e) => e.signal)).toEqual(['thread company']);
  });

  it('proposes from the domain, but never from a public mail provider', async () => {
    const h = await polled(
      mail('x1', 't1', 'X <x@venue.invalid>'),
      mail('g1', 't2', 'G <g@outlook.com>'),
    );
    await h.service.setContactRole('boss@venue.invalid', 'venue', 'test');
    await h.service.setContactRole('friend@outlook.com', 'venue', 'test');
    expect((await only(h, 'x@venue.invalid'))?.proposal).toBe('venue');
    expect((await only(h, 'g@outlook.com'))?.evidence).toEqual([]);
  });

  it('proposes nothing for a document-share sender, and google.com is no domain evidence', async () => {
    const h = await polled(
      mail('d1', 't1', 'Drive <drive-shares-dm-noreply@google.com>'),
      mail('f1', 't2', 'Forms <forms-receipts-noreply@google.com>'),
    );
    await h.service.setContactRole('other@google.com', 'noise', 'test');
    expect((await only(h, 'forms-receipts-noreply@google.com'))?.evidence).toEqual([]);
    const drive = await only(h, 'drive-shares-dm-noreply@google.com');
    expect(drive).toMatchObject({ documentShare: true, proposal: undefined, evidence: [] });
  });

  it('proposes from three model verdicts of one intent, and proposes nothing on a conflict', async () => {
    const h = await polled(
      ...[1, 2, 3].map((n) => mail(`s${String(n)}`, `t${String(n)}`, 'S <s@venue.invalid>', n)),
    );
    for (const m of await h.repos.inbound.findRecent(10)) {
      await h.repos.inbound.update(m._id, {
        triage: { ...(m.triage as NonNullable<typeof m.triage>), intent: 'sponsor_enquiry' },
      });
    }
    expect((await only(h, 's@venue.invalid'))?.proposal).toBe('sponsor');
    await h.service.setContactRole('boss@venue.invalid', 'venue', 'test');
    const s = await only(h, 's@venue.invalid');
    expect(s?.proposal).toBeUndefined();
    expect(formatRolelessSenders(s ? [s] : []).join('\n')).toContain('CONFLICT, nothing proposed');
  });
});
