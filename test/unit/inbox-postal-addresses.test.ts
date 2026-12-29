import { describe, expect, it } from 'vitest';
import { postalAddresses, redactForTriage } from '../../src/inbox/redact.js';

/** M9: the addresses the redaction masks, read in code from the same text, before any model sees it. */
describe('postalAddresses', () => {
  it('reads exactly what redaction masks, joining consecutive lines into one address', () => {
    const body = [
      'Hi, the room is ready.',
      'NORVELA',
      'Rua das Flores 1',
      '1000-001 Lisboa',
      'See you on the 23rd.',
    ].join('\n');
    expect(postalAddresses(body)).toEqual(['Rua das Flores 1, 1000-001 Lisboa']);
    expect(redactForTriage(body, 4000)).toContain('[address]\n[address]');
    expect(redactForTriage(body, 4000)).not.toContain('Flores');
  });

  it('drops an email or a phone number on the same line, and keeps two separate addresses apart', () => {
    const body =
      'Rua A 1, 1000-001 Lisboa | ana@x.example | +351 912 345 678\nThanks\nAvenida B 2, 1000-002 Lisboa';
    expect(postalAddresses(body)).toEqual([
      'Rua A 1, 1000-001 Lisboa',
      'Avenida B 2, 1000-002 Lisboa',
    ]);
  });

  it('reads nothing from quoted history or after the signature separator, as the redaction does', () => {
    const body = ['Thanks!', '-- ', 'Rua C 3, 1000-003 Lisboa'].join('\n');
    expect(postalAddresses(body)).toEqual([]);
    const quoted = ['Yes.', 'On Mon, 3 Nov 2026, Ana wrote:', 'Rua D 4, 1000-004 Lisboa'].join(
      '\n',
    );
    expect(postalAddresses(quoted)).toEqual([]);
  });

  it('never keeps a line with something shaped like a bank detail', () => {
    const iban = ['PT50', '0002', '0123', '1234', '5678', '9015', '4'].join(' ');
    expect(postalAddresses(`Rua E 5, 1000-005 Lisboa ${iban}`)).toEqual([]);
  });
});
