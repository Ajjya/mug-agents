import { describe, expect, it } from 'vitest';
import { findResiduals, isPhoneShaped, refuses } from '../../src/inbox/residual.js';

const kinds = (t: string, allow: string[] = []) =>
  findResiduals(t, allow).map((r) => `${r.kind}:${r.match}`);

describe('residual scan: what still looks like contact data after anonymisation', () => {
  it('finds an address, a phone number, a vanity number and a bare domain', () => {
    expect(kinds('write to real.person@vendor.example.org')).toEqual([
      'email address:real.person@vendor.example.org',
    ]);
    expect(kinds('call +351 912 345 678')).toEqual(['phone number:+351 912 345 678']);
    expect(kinds('call 888-GO-MARLO now')).toEqual(['phone number:888-GO-MARLO']);
    expect(kinds('see quillfeathermugs.com for more')).toEqual(['domain:quillfeathermugs.com']);
    expect(kinds('survey https://survey.vendor.io/s/123?client=ACME42')).toContain(
      'domain:survey.vendor.io',
    );
  });
  it('leaves alone what the anonymiser produces and what identifies nobody', () => {
    expect(
      kinds(
        'person1@example.invalid, [phone], [encoded-address-removed], https://www.linkedin.com/in/x, meetup.com/group, 2026-11-03, 12.12.2026, v1.2 e.g. abstract.pdf',
      ),
    ).toEqual([]);
  });
  it('a host a human allowed is not reported; its subdomains are not either', () => {
    expect(
      kinds('quillfeathermugs.com and app.quillfeathermugs.com', ['quillfeathermugs.com']),
    ).toEqual([]);
  });
});

describe('phone numbers have a shape; long digit runs do not', () => {
  it('ids and order numbers are not phone numbers', () => {
    for (const t of [
      'workspace 10111111111111-10222222222222 joined', // a Slack workspace id
      'activity 7123456789012345678', // a LinkedIn activity id
      'https://www.linkedin.com/feed/update/urn:li:activity:7123456789012345678',
      'order 1234567 shipped', // a 7-digit run on its own
      'order #912345678',
      'server 192.168.100.200 is up',
      'ticket ABC-1234567 open',
    ])
      expect(kinds(t, ['linkedin.com']), t).toEqual([]);
  });
  it('real phone numbers in their usual shapes still refuse', () => {
    for (const p of [
      '+351 912 345 678',
      '+351912345678',
      '912 345 678',
      '912345678',
      '(888) 555-0100',
      '+1 (888) 555-0100',
      '+44 20 7946 0958',
      '00351 912 345 678',
      '21 123 4567',
    ])
      expect(kinds(`call ${p} today`), p).toEqual([`phone number:${p}`]);
  });
  it('isPhoneShaped: 7 to 15 digits, groups of at most 5, single separators', () => {
    expect(isPhoneShaped('1234567890123456')).toBe(false); // 16 digits: longer than E.164 allows
    expect(isPhoneShaped('12345678')).toBe(false); // one 8-digit run
    expect(isPhoneShaped('123-45678')).toBe(true);
    expect(isPhoneShaped('123456-78901')).toBe(false); // a 6-digit group
    expect(isPhoneShaped('2026-11-03')).toBe(false);
  });
});

describe('the policy: personal data refuses, a domain warns', () => {
  it('a known real name that survived is personal data', () => {
    expect(findResiduals('thanks, Ana Costa', [], ['Ana Costa'])).toEqual([
      { kind: 'personal name', match: 'Ana Costa' },
    ]);
    expect(findResiduals('banana costume', [], ['Ana Costa'])).toEqual([]);
  });
  it('refuses() is true for an address, a phone and a name, false for a domain', () => {
    expect(refuses({ kind: 'email address', match: 'x' })).toBe(true);
    expect(refuses({ kind: 'phone number', match: 'x' })).toBe(true);
    expect(refuses({ kind: 'personal name', match: 'x' })).toBe(true);
    expect(refuses({ kind: 'domain', match: 'quillfeathermugs.com' })).toBe(false);
  });
});
