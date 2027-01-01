import { describe, expect, it } from 'vitest';
import { channelOf, chooseDelivery } from '../../src/agents/speakers/delivery.js';
import { InboxInputError } from '../../src/inbox/inbox.service.js';
import { FakeGmail, type FixtureMessage } from '../support/fake-gmail.js';
import { buildInboxHarness } from '../support/inbox-harness.js';

describe('chooseDelivery (pure)', () => {
  it('is email when an address exists, else the first handle, else no_contact', () => {
    expect(chooseDelivery({ emails: ['a@b.invalid'], handles: { linkedin: 'x' } })).toBe('email');
    expect(chooseDelivery({ emails: [], handles: { whatsapp: '+351', linkedin: 'l' } })).toBe(
      'manual:linkedin',
    );
    expect(chooseDelivery({ emails: [], handles: { whatsapp: '+351' } })).toBe('manual:whatsapp');
    expect(chooseDelivery({ emails: [], handles: { other: 'signal' } })).toBe('manual:other');
    expect(chooseDelivery({ emails: [], handles: {} })).toBe('no_contact');
    expect(channelOf('manual:linkedin')).toBe('linkedin');
    expect(channelOf('no_contact')).toBeNull();
  });
});

describe('inbox link --adopt-address', () => {
  const msg: FixtureMessage = {
    id: 'm1',
    threadId: 't1',
    labels: ['Label_1'],
    receivedAt: '2026-10-30T09:00:00.000Z',
    from: 'Ana <ana@speakers.invalid>',
    to: 'organiser@mug.invalid',
    subject: 'Re: talk',
    messageId: '<m1@speakers.invalid>',
    body: 'Hello',
    attachments: [],
  };

  async function setup() {
    const gmail = FakeGmail.empty();
    gmail.receive(msg);
    const h = buildInboxHarness({ gmail });
    const event = await h.repos.events.insert({
      title: 'Meetup',
      phase: 'planning',
      date: '2026-12-12T00:00:00.000Z',
      coHostOrganisationIds: [],
      agenda: [],
    });
    const ana = await h.repos.speakers.insert({
      name: 'Ana Pires',
      emails: [],
      handles: { linkedin: 'ana-pires' },
      topics: [],
      links: {},
      perEvent: [{ eventId: event._id, status: 'invited', updatedAt: '2026-10-01T00:00:00.000Z' }],
    });
    await h.service.poll({ now: new Date('2026-11-01T12:00:00Z') });
    const stored = await h.repos.inbound.findByGmailId('m1');
    return { h, event, ana, messageId: stored?._id ?? '' };
  }

  it('records the sender address only with the flag', async () => {
    const { h, event, ana, messageId } = await setup();
    await h.service.link(messageId, ana._id, event._id);
    expect((await h.repos.speakers.findById(ana._id))?.emails).toEqual([]);
    const r = await h.service.link(messageId, ana._id, event._id, { adoptAddress: true });
    expect(r.adoptedAddress).toBe('ana@speakers.invalid');
    expect((await h.repos.speakers.findById(ana._id))?.emails).toEqual(['ana@speakers.invalid']);
    expect((await h.repos.speakers.findByEmail('ANA@speakers.invalid'))?._id).toBe(ana._id);
    // idempotent
    expect(
      (await h.service.link(messageId, ana._id, event._id, { adoptAddress: true })).adoptedAddress,
    ).toBeUndefined();
  });

  it('refuses an address that already belongs to another speaker', async () => {
    const { h, event, ana, messageId } = await setup();
    await h.repos.speakers.insert({
      name: 'Rui',
      emails: ['ana@speakers.invalid'],
      handles: {},
      topics: [],
      links: {},
      perEvent: [],
    });
    await expect(
      h.service.link(messageId, ana._id, event._id, { adoptAddress: true }),
    ).rejects.toThrow(InboxInputError);
    expect((await h.repos.speakers.findById(ana._id))?.emails).toEqual([]);
  });
});
