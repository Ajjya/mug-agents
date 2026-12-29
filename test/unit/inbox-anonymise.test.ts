import { describe, expect, it } from 'vitest';
import { Pseudonymiser, PseudonymMapSchema, emptyMap } from '../../src/inbox/anonymise.js';
import { findResiduals } from '../../src/inbox/residual.js';

describe('Pseudonymiser: stable, fictional, consistent (spec 8)', () => {
  it('the same person is the same pseudonym every time, and across instances loaded from the map', () => {
    const a = new Pseudonymiser();
    const p1 = a.person('Ana Costa');
    expect(a.person('Ana Costa')).toBe(p1);
    expect(a.person('  Ana Costa ')).toBe(p1);
    expect(a.person('Rui Alves')).not.toBe(p1);
    const b = new Pseudonymiser(PseudonymMapSchema.parse(JSON.parse(JSON.stringify(a.map))));
    expect(b.person('Ana Costa')).toBe(p1);
    expect(b.person('Rui Alves')).toBe(a.person('Rui Alves'));
  });

  it('is deterministic: the same real names in the same order give the same pseudonyms', () => {
    const run = () => {
      const p = new Pseudonymiser();
      return [p.person('A One'), p.person('B Two'), p.organisation('Acme'), p.address('A@B.com')];
    };
    expect(run()).toEqual(run());
  });

  it('pseudonyms are obviously fictional, distinct, and addresses end in .invalid', () => {
    const p = new Pseudonymiser();
    const names = Array.from({ length: 40 }, (_, i) => p.person(`Real Person ${String(i)}`));
    expect(new Set(names).size).toBe(40);
    expect(p.address('x@y.com')).toMatch(/^person\d+@example\.invalid$/);
    expect(p.organisation('Real Employer plc')).toMatch(
      /Ltd\.|Analytics|Works|Daughters|Systems|Studios|Co\.|Software|Logistics|Data/,
    );
  });

  it('text() replaces names, organisations and every email address, case-insensitively', () => {
    const p = new Pseudonymiser();
    p.learn('person', 'Ana Costa');
    p.learn('organisation', 'Real Employer plc');
    const out = p.text(
      'Hi, ANA COSTA from Real Employer plc here (ana.costa@real-employer.com). Cheers, ana costa',
    );
    expect(out).not.toMatch(/Ana Costa|Real Employer|real-employer/i);
    expect(out).toContain(p.person('Ana Costa'));
    expect(out).toContain(p.organisation('Real Employer plc'));
    expect(out).toContain(p.address('ana.costa@real-employer.com'));
    expect(out.split(p.person('Ana Costa'))).toHaveLength(3); // both mentions, whatever the case
  });

  it('longest first: "Ana Costa" is replaced as a whole, not as "Ana" plus a stray "Costa"', () => {
    const p = new Pseudonymiser();
    p.learn('person', 'Ana');
    p.learn('person', 'Ana Costa');
    const out = p.text('Ana Costa wrote. Ana agreed.');
    expect(out).toBe(`${p.person('Ana Costa')} wrote. ${p.person('Ana')} agreed.`);
  });

  it('a pseudonym is never re-matched by a later, shorter real name', () => {
    // The pseudonym of "Ana Costa" is "Wendeline Gooseberry". If "Wendeline" is ALSO a real name in the
    // mapping, the first replacement must not be corrupted by the second.
    const p = new Pseudonymiser({
      people: { 'Ana Costa': 'Wendeline Gooseberry', Wendeline: 'Zara Quillfeather' },
      organisations: {},
      addresses: {},
    });
    expect(p.text('Ana Costa and Wendeline met.')).toBe(
      'Wendeline Gooseberry and Zara Quillfeather met.',
    );
  });

  it('does not touch a name inside a longer word', () => {
    const p = new Pseudonymiser();
    p.learn('person', 'Ana');
    expect(p.text('Banana and Anatolia, but Ana yes.')).toBe(
      `Banana and Anatolia, but ${p.person('Ana')} yes.`,
    );
  });

  it('a name with regex metacharacters is matched literally', () => {
    const p = new Pseudonymiser();
    p.learn('organisation', 'C++ (Lisbon) Users');
    expect(p.text('The C++ (Lisbon) Users group')).toContain(p.organisation('C++ (Lisbon) Users'));
  });

  it('also masks phone numbers and postal address lines, and keeps quoted history (redaction handles that later)', () => {
    const p = new Pseudonymiser();
    const out = p.text(
      'Call +351 912 345 678.\nRua das Flores 12\n1000-001 Lisboa\n> quoted line stays',
    );
    expect(out).toBe('Call [phone].\n[address]\n[address]\n> quoted line stays');
  });

  it('the map can be written and read back (strict)', () => {
    const m = emptyMap();
    expect(PseudonymMapSchema.parse(m)).toEqual(m);
    expect(() => PseudonymMapSchema.parse({ ...m, extra: 1 })).toThrow();
  });
});

describe('addresses hidden where the plain pattern cannot see them (URLs and encoded blobs)', () => {
  const ADDRESS = 'oriel.vantongeren@cogwheel-marmalade.pt';
  const b64 = Buffer.from(ADDRESS).toString('base64');
  const b64url = Buffer.from(ADDRESS).toString('base64url');
  const double = Buffer.from(b64).toString('base64');
  const pct = ADDRESS.replace('@', '%40');
  /** Every encoding the address could come back in. */
  const FORMS = [
    ADDRESS,
    ADDRESS.toUpperCase(),
    pct,
    b64,
    b64.replace(/=+$/, ''),
    b64url,
    double,
    Buffer.from(ADDRESS).toString('hex'),
  ];

  const body = [
    'You have been invited to MUG Lisbon.',
    `View in calendar: https://www.google.com/calendar/event?action=VIEW&eid=abc&tok=${b64url}&ctz=Europe%2FLisbon&hl=en&es=1&mark_sender_as_known=${b64}`,
    `Unsubscribe: https://example.invalid/u/${b64url}/confirm`,
    `Reply to ${pct} or use this code: ${double}`,
    `Reference blob on its own line:\n${b64}`,
    `Spelled out: ${Buffer.from(ADDRESS).toString('hex')}`,
    'Plain: write to someone@example.com for help.',
  ].join('\n');

  it('a known address base64-encoded in a URL parameter is gone after anonymising, in every encoding', () => {
    const out = new Pseudonymiser().text(body);
    for (const form of FORMS) {
      expect(out, form).not.toContain(form);
      expect(out.toLowerCase(), form).not.toContain(form.toLowerCase());
    }
    expect(out).not.toMatch(/oriel|vantongeren|cogwheel/i);
  });

  it('strips query strings but keeps scheme, host and path (the message still reads as a calendar link)', () => {
    const out = new Pseudonymiser().text(body);
    expect(out).toContain('https://www.google.com/calendar/event');
    expect(out).not.toMatch(/tok=|mark_sender_as_known=|eid=abc|ctz=/);
  });

  it('a base64 blob in the PATH (no query string to strip) is still caught by decoding it', () => {
    const out = new Pseudonymiser().text(
      `Unsubscribe: https://example.invalid/u/${b64url}/confirm`,
    );
    expect(out).not.toContain(b64url);
    expect(out).toContain('https://example.invalid/u/');
    expect(out).toContain('/confirm');
  });

  it('leaves ordinary long words and plain base64 that is not an address alone, and still pseudonymises plain addresses', () => {
    const harmless = Buffer.from('a perfectly ordinary sentence with no address in it').toString(
      'base64',
    );
    const p = new Pseudonymiser();
    const out = p.text(`Internationalisationconsiderations ${harmless} and someone@example.com`);
    expect(out).toContain('Internationalisationconsiderations');
    expect(out).toContain(harmless);
    expect(out).not.toContain('someone@example.com');
    expect(out).toMatch(/person1@example\.invalid/);
  });

  it('the same address, found plain and found percent-encoded, is the same pseudonym', () => {
    const p = new Pseudonymiser();
    const out = p.text(`${ADDRESS} then ${pct}`);
    const pseudonym = p.address(ADDRESS);
    expect(out.split(pseudonym)).toHaveLength(3);
  });
});

describe('links and scripts: hrefs are redacted whatever the visible text says; Cyrillic names are names', () => {
  it('a tel: href whose visible text is already redacted loses its number too', () => {
    const out = new Pseudonymiser().text('T. [phone]<tel:+351%20912%20345%20678>');
    expect(out).not.toMatch(/912|345|678/);
    expect(out).toContain('[phone]');
  });
  it('a mailto: href whose visible text is already redacted loses its address and its query', () => {
    const out = new Pseudonymiser().text(
      'Write to [email]<mailto:ana.costa@real-employer.com?subject=Hello%20Ana&body=my%20secret>',
    );
    expect(out).not.toMatch(/ana\.costa|real-employer|Hello|secret/);
    expect(out).toMatch(/mailto:person1@example\.invalid/);
  });
  it('the same address in a mailto: and in the text gets the same pseudonym', () => {
    const out = new Pseudonymiser().text('a@real.example.com and <mailto:a@real.example.com>');
    expect(out.match(/person1@example\.invalid/g)).toHaveLength(2);
  });
  it('WhatsApp links lose the number', () => {
    expect(new Pseudonymiser().text('chat https://wa.me/351912345678 now')).not.toMatch(/351912/);
  });

  it('a Cyrillic name registered as such is pseudonymised like a Latin one, everywhere', () => {
    const p = new Pseudonymiser();
    p.learn('person', 'Владислава Приходько');
    const out = p.text('З повагою,\nВладислава Приходько\n\nвладислава приходько ще раз');
    expect(out).not.toMatch(/Владислава|Приходько|владислава/);
    expect(out.match(new RegExp(p.person('Владислава Приходько'), 'g'))).toHaveLength(2);
  });
  it('a name registered in Latin is also recognised when the text spells it in Cyrillic', () => {
    const p = new Pseudonymiser();
    const fake = p.person('Vladyslava Prykhodko');
    const out = p.text('З повагою, Владислава Приходько. Vladyslava Prykhodko, вона.');
    expect(out).not.toMatch(/Владислава|Приходько|Vladyslava|Prykhodko/);
    expect(out.split(fake)).toHaveLength(3); // both spellings, the one pseudonym
  });
  it('a Cyrillic word that is not a known name is left alone', () => {
    const p = new Pseudonymiser();
    p.person('Vladyslava Prykhodko');
    expect(p.text('Дякую за лист, зустрінемось у Лісабоні')).toBe(
      'Дякую за лист, зустрінемось у Лісабоні',
    );
  });
});

describe('hosts are pseudonymised whole, never by a token inside them', () => {
  const body =
    'Join at https://mongodb.zoom.com/j/123 or see mongodb.com/events, and MongoDB Atlas docs at https://www.mongodb.com/docs. Ana-costa.dev has the slides.';
  const world = () => {
    const p = new Pseudonymiser();
    for (let i = 0; i < 4; i++) p.learn('organisation', `Filler Org ${String(i)}`); // so MongoDB gets a numbered pseudonym
    p.learn('organisation', 'MongoDB');
    p.learn('person', 'Ana Costa');
    return p;
  };

  it('each host becomes one fictional host; the organisation in prose is still replaced; no debris', () => {
    const p = world();
    const out = p.text(body);
    expect(out).not.toMatch(/mongodb|ana-costa/i);
    expect(out).not.toMatch(/ \d*\.com|\d\.zoom|Systems \d?\.?\w*\.com/); // no "Gizmo Hollow Systems 2.com"
    expect(p.map.hosts).toEqual({
      'mongodb.zoom.com': 'site1.example',
      'www.mongodb.com': 'site2.example', // URL hosts first, then bare hosts
      'mongodb.com': 'site3.example',
      'ana-costa.dev': 'site4.example',
    });
    expect(out).toContain('https://site1.example/j/123');
    expect(out).toContain('site3.example/events');
    expect(out).toContain(`${p.organisation('MongoDB')} Atlas`);
    // nothing for the scan to flag: the hosts it would have called debris are gone
    expect(findResiduals(out).filter((r) => r.kind === 'domain')).toEqual([]);
  });

  it('the host mapping is stable through the mapping file', () => {
    const first = world();
    first.text(body);
    const again = new Pseudonymiser(
      PseudonymMapSchema.parse(JSON.parse(JSON.stringify(first.map))),
    );
    expect(again.text('mongodb.com')).toBe('site3.example');
    expect(again.text('https://mongodb.zoom.com/j/9')).toBe('https://site1.example/j/9');
  });

  it('a host that names nobody we know stays as it is (a public site; the scan only warns)', () => {
    const p = world();
    expect(p.text('read archtenet.dev and pkg.go.dev')).toBe('read archtenet.dev and pkg.go.dev');
    expect(p.map.hosts).toEqual({});
  });

  it('a mapping file written before hosts existed still loads', () => {
    expect(PseudonymMapSchema.parse({ people: {}, organisations: {}, addresses: {} })).toEqual({
      people: {},
      organisations: {},
      addresses: {},
    });
  });
});

describe('names inside a URL path become the pseudonym as a slug', () => {
  const world = () => {
    const p = new Pseudonymiser();
    p.learn('organisation', 'MongoDB');
    p.learn('organisation', 'Lisbon JUG');
    p.learn('person', 'Ana Costa');
    return p;
  };

  it('a path keeps working as a path: no spaces, the slug of the pseudonym, every spelling of the name', () => {
    const p = world();
    const mongo = p.organisation('MongoDB'); // Cogwheel & Marmalade Ltd.
    const jug = p.organisation('Lisbon JUG');
    const ana = p.person('Ana Costa');
    const slug = (x: string) =>
      x
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '-')
        .replace(/^-|-$/g, '');
    const out = p.text(
      [
        'https://www.linkedin.com/company/mongodb/posts',
        'https://linkedin.com/in/ana-costa-123',
        'https://x.com/AnaCosta',
        'https://meetup.com/lisbon_jug/events/1',
        'https://site.example/a/Lisbon%20JUG/b',
        'linkedin.com/company/mongodb',
        'mdb.link/AnaCosta', // no scheme, and a top-level domain no list knows
        'MongoDB and Ana Costa in prose.',
      ].join('\n'),
    );
    expect(out.split('\n')).toEqual([
      `https://www.linkedin.com/company/${slug(mongo)}/posts`,
      `https://linkedin.com/in/${slug(ana)}-123`,
      `https://x.com/${slug(ana)}`,
      `https://meetup.com/${slug(jug)}/events/1`,
      `https://site.example/a/${slug(jug)}/b`,
      `linkedin.com/company/${slug(mongo)}`,
      `mdb.link/${slug(ana)}`,
      `${mongo} and ${ana} in prose.`, // prose keeps the pseudonym as written
    ]);
    for (const line of out.split('\n').slice(0, 7)) expect(line).not.toMatch(/\s/);
  });

  it('a path that names nobody known is untouched', () => {
    expect(world().text('https://github.com/vercel/next.js/issues/42')).toBe(
      'https://github.com/vercel/next.js/issues/42',
    );
  });
});
