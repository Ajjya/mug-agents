import { describe, expect, it } from 'vitest';
import type { MailForPass } from '../../src/events/event-mail.js';
import type { MailFactsOut } from '../../src/events/suggest.js';
import type { LlmCallRecord } from '../../src/llm/model.types.js';
import type { StructuredCall } from '../../src/llm/structured.js';
import { MailPass, batches, type MailPassDeps } from '../../src/intake/mail/mail-pass.js';
import type { LedgerStore } from '../../src/record/ledger.js';
import { declareWrite } from '../../src/record/provenance.js';
import { buildIntake, seed } from '../support/intake-harness.js';

/**
 * M9: the mail pass over the intake's own in-memory stores and the Telegram transport, with the model stubbed. Each
 * test names the rule it holds.
 */

const ANA = { address: 'ana@norvela.example', name: 'Ana Silva' };
const RUI = { address: 'rui@norvela.example', name: 'Rui Costa' };

function mailOf(
  eventId: string,
  over: Partial<MailForPass> & Pick<MailForPass, 'id' | 'text'>,
): MailForPass {
  return {
    eventId,
    threadId: 't1',
    subject: 'Room for February',
    receivedAt: '2026-11-14T10:00:00.000Z',
    from: ANA,
    contact: { name: 'Ana Silva', role: 'venue' },
    ...over,
  };
}

const ID = (n: number): string => n.toString(16).padStart(24, 'a');

interface Stub {
  call: StructuredCall;
  prompts: string[];
}

/** The model, stubbed: each call returns the next answer, pointing at sentences by message index of THAT call. */
function stub(answers: MailFactsOut[]): Stub {
  const prompts: string[] = [];
  const record: LlmCallRecord = {
    node: 'mail-facts',
    model: 'stub:stub',
    attempt: 1,
    rung: 0,
    tokensIn: 1000,
    tokensOut: 200,
    latencyMs: 1,
    outcome: 'valid',
    constrained: false,
  };
  const call = ((_schema: unknown, prompt: string) => {
    prompts.push(prompt);
    const value = answers.shift() ?? { facts: [] };
    return Promise.resolve({
      value,
      calls: [record],
      model: { provider: 'ollama', model: 'stub' },
    });
  }) as unknown as StructuredCall;
  return { call, prompts };
}

async function setup(o: { cap?: number; ledgerEmpty?: boolean } = {}) {
  const h = await buildIntake();
  const read: string[] = [];
  const mail: MailForPass[] = [];
  const reader: MailPassDeps['reader'] = {
    linkedForPass: (ids) => Promise.resolve(mail.filter((m) => ids.includes(m.eventId))),
    markFactsRead: (ids, at) => {
      for (const id of ids) {
        read.push(id);
        const m = mail.find((x) => x.id === id);
        if (m) m.factsReadAt = at;
      }
      return Promise.resolve();
    },
    receivedAt: (id) => Promise.resolve(mail.find((m) => m.id === id)?.receivedAt),
  };
  const ledger: Pick<LedgerStore, 'forEntity'> = o.ledgerEmpty
    ? { forEntity: () => Promise.resolve([]) }
    : {
        forEntity: async (entity, id) =>
          entity === 'event'
            ? await h.events.ledger.forEntity(entity, id)
            : await h.organisations.ledger.forEntity(entity, id),
      };
  const world = (h.intake as unknown as { d: { world: MailPassDeps['world'] } }).d.world;
  const pass = (s: Stub): MailPass =>
    new MailPass({
      world,
      reader,
      facts: h.facts,
      intake: h.intake,
      ledger,
      call: s.call,
      relaySenders: ['notification@slack.com'],
      ownAddresses: ['organiser@example.org'],
      cap: o.cap ?? 5,
      timeZone: 'Europe/Lisbon',
      now: () => h.clock.now,
      log: () => undefined,
    });
  return { ...h, mail, read, pass };
}

const CAPACITY = 'The room has seats for 50 people.';
const UNTIL = 'We need the room back by 21:00.';

describe('M9 mail pass: report mode', () => {
  it('reports what it would propose, with sender and sentence, and stores, queues and marks nothing', async () => {
    const h = await setup();
    h.mail.push(
      mailOf(h.feb._id, { id: ID(1), text: `Hello. ${CAPACITY} ${UNTIL}` }),
      mailOf(h.feb._id, {
        id: ID(2),
        text: 'New registration for Vector search in production',
        from: { address: 'noreply@luma-mail.com' },
        contact: { role: 'platform' },
      }),
      mailOf(h.feb._id, {
        id: ID(3),
        text: 'Ana mentioned you',
        from: { address: 'notification@slack.com' },
        contact: { role: 'platform' },
      }),
    );
    const s = stub([
      {
        facts: [
          { field: 'capacity', span: '50 people', sentence: CAPACITY, message: 0 },
          { field: 'end_time', span: '21:00', sentence: UNTIL, message: 0 },
        ],
      },
    ]);
    const r = await h.pass(s).run({ mode: 'report' });
    const feb = r.events.find((e) => e.eventId === h.feb._id);
    expect(feb?.offered.map((f) => f.display).sort()).toEqual(['capacity: 50', 'end time: 21:00']);
    expect(feb?.offered[0]?.sources[0]).toMatch(/^Ana Silva \(venue\) · 2026-11-14$/);
    expect(r.excluded).toEqual({ 'machine notice': 1, relay: 1 });
    // Only the person's message reached the model.
    expect(s.prompts).toHaveLength(1);
    expect(s.prompts[0]).not.toContain('New registration');
    expect(await h.facts.count()).toBe(0);
    expect(await h.proposals.count()).toBe(0);
    expect(h.read).toEqual([]);
  });

  it('a past event is not read at all, unless --include-past; nothing waits on it either way', async () => {
    const h = await setup();
    const past = await seed(() =>
      h.admin.create({
        title: 'November',
        phase: 'done',
        date: '2026-11-04T18:00:00.000Z',
        coHostOrganisationIds: [],
        agenda: [],
      }),
    );
    h.mail.push(mailOf(past._id, { id: ID(1), text: CAPACITY }));
    const answer = {
      facts: [{ field: 'capacity' as const, span: '50 people', sentence: CAPACITY, message: 0 }],
    };
    const s = stub([answer]);
    const r = await h.pass(s).run({ mode: 'report' });
    expect(s.prompts).toHaveLength(0);
    expect(r.excluded['event passed or closed']).toBe(1);
    const s2 = stub([answer]);
    const r2 = await h.pass(s2).run({ mode: 'report', includePast: true });
    expect(s2.prompts).toHaveLength(1);
    const nov = r2.events.find((e) => e.eventId === past._id);
    expect(nov?.offered).toEqual([]);
    expect(nov?.dormant.map((d) => d.display)).toEqual(['capacity: 50']);
  });
});

describe('M9 mail pass: live', () => {
  it('rules 1-3: one proposal per event, each fact once with every sender; the bot sends it once', async () => {
    const h = await setup();
    h.mail.push(
      mailOf(h.feb._id, { id: ID(1), text: `${CAPACITY} ${UNTIL}` }),
      mailOf(h.feb._id, {
        id: ID(2),
        text: 'Just to confirm: we can seat 50 people.',
        from: RUI,
        contact: { name: 'Rui Costa', role: 'venue' },
        receivedAt: '2026-11-16T10:00:00.000Z',
      }),
    );
    const s = stub([
      {
        facts: [
          { field: 'capacity', span: '50 people', sentence: CAPACITY, message: 0 },
          { field: 'end_time', span: '21:00', sentence: UNTIL, message: 0 },
          {
            field: 'capacity',
            span: '50 people',
            sentence: 'Just to confirm: we can seat 50 people.',
            message: 1,
          },
        ],
      },
    ]);
    await h.pass(s).run({ mode: 'live' });
    const ps = await h.proposals.list();
    expect(ps).toHaveLength(1);
    const p = ps[0];
    if (p?.payload.kind !== 'mail') throw new Error('expected a mail proposal');
    expect(p.payload.items).toHaveLength(2);
    const cap = p.payload.items.find((i) => i.key === 'capacity');
    expect(cap?.sources.map((x) => x.from.display)).toEqual(['Ana Silva', 'Rui Costa']);
    expect(await h.facts.count()).toBe(2);
    expect(h.read.sort()).toEqual([ID(1), ID(2)]);

    await h.bot.syncOnce('2026-01-01T00:00:00.000Z');
    expect(h.api.sent).toHaveLength(1);
    expect(h.api.sent[0]?.text).toContain('2 things from your mail');
    expect(h.api.sent[0]?.text).toContain(
      'Ana Silva (venue) · 2026-11-14: «The room has seats for 50 people.»',
    );
    expect(h.api.sent[0]?.text).toContain('also said by Rui Costa (venue) · 2026-11-16');
  });

  it('idempotent: a second run calls no model, changes no proposal, sends nothing', async () => {
    const h = await setup();
    h.mail.push(mailOf(h.feb._id, { id: ID(1), text: CAPACITY }));
    const s = stub([
      { facts: [{ field: 'capacity', span: '50 people', sentence: CAPACITY, message: 0 }] },
    ]);
    await h.pass(s).run({ mode: 'live' });
    await h.bot.syncOnce('2026-01-01T00:00:00.000Z');
    const before = (await h.proposals.list())[0]?.version;
    const sent = h.api.sent.length;
    await h.pass(s).run({ mode: 'live' });
    await h.bot.syncOnce('2026-01-01T00:00:00.000Z');
    expect(s.prompts).toHaveLength(1);
    expect((await h.proposals.list())[0]?.version).toBe(before);
    expect(await h.proposals.count()).toBe(1);
    expect(h.api.sent.length).toBe(sent);
    expect(h.api.edits).toHaveLength(0);
  });

  it('rule 4: Write writes the ticked, declines the rest; a declined VALUE is never offered again, another value is', async () => {
    const h = await setup();
    h.mail.push(mailOf(h.feb._id, { id: ID(1), text: `${CAPACITY} ${UNTIL}` }));
    await h
      .pass(
        stub([
          {
            facts: [
              { field: 'capacity', span: '50 people', sentence: CAPACITY, message: 0 },
              { field: 'end_time', span: '21:00', sentence: UNTIL, message: 0 },
            ],
          },
        ]),
      )
      .run({ mode: 'live' });
    const p = (await h.proposals.list())[0];
    if (p?.payload.kind !== 'mail') throw new Error('expected a mail proposal');
    const capAt = p.payload.items.findIndex((i) => i.key === 'capacity');
    await h.web(p._id, { t: 'toggle', field: capAt, to: true });
    const w = await h.web(p._id, { t: 'write' });
    expect(w.notice).toBe('Written.');
    const feb = await h.admin.find(h.feb._id);
    expect(feb.capacity).toEqual({
      value: 50,
      source: { kind: 'mail', messageId: ID(1), quote: CAPACITY },
    });
    const entry = h.events.ledger.entries.at(-1);
    expect(entry?.via).toBe('mail');
    expect(entry?.changes.find((c) => c.path.startsWith('capacity'))?.source).toEqual({
      kind: 'mail',
      messageId: ID(1),
      quote: CAPACITY,
    });
    const end = (await h.facts.forEvent(h.feb._id)).find((f) => f.field === 'endTime');
    expect(end?.state).toBe('declined');
    expect(end?.declinedOn).toBe(p._id);

    // NORVELA repeats 21:00, and later says 22:00.
    h.mail.push(
      mailOf(h.feb._id, {
        id: ID(2),
        text: 'Reminder: we need the room back by 21:00.',
        receivedAt: '2026-11-20T10:00:00.000Z',
      }),
      mailOf(h.feb._id, {
        id: ID(3),
        text: 'Good news, you can stay until 22:00.',
        receivedAt: '2026-11-21T10:00:00.000Z',
      }),
    );
    const r = await h
      .pass(
        stub([
          {
            facts: [
              {
                field: 'end_time',
                span: '21:00',
                sentence: 'Reminder: we need the room back by 21:00.',
                message: 0,
              },
              {
                field: 'end_time',
                span: '22:00',
                sentence: 'Good news, you can stay until 22:00.',
                message: 1,
              },
            ],
          },
        ]),
      )
      .run({ mode: 'live' });
    const febReport = r.events.find((e) => e.eventId === h.feb._id);
    expect(febReport?.offered.map((f) => f.display)).toEqual(['end time: 22:00']);
    expect(febReport?.declinedRepeat.map((f) => f.display)).toEqual(['end time: 21:00']);
    // The declined fact keeps its state, and records the new message as a source only.
    const declined = (await h.facts.forEvent(h.feb._id)).find((f) => f.value === '21:00');
    expect(declined?.state).toBe('declined');
    expect(declined?.sources.map((s) => s.messageId)).toEqual([ID(1), ID(2)]);
  });

  it('the negation guard: a sentence with a cue is held and asked [Added] [No longer] [Neither] first', async () => {
    const h = await setup();
    const sentence = 'Unfortunately we are unable to provide pizza and drinks this time.';
    h.mail.push(mailOf(h.feb._id, { id: ID(1), text: sentence }));
    await h
      .pass(stub([{ facts: [{ field: 'food', span: 'pizza and drinks', sentence, message: 0 }] }]))
      .run({ mode: 'live' });
    const p = (await h.proposals.list())[0];
    if (p?.payload.kind !== 'mail') throw new Error('expected a mail proposal');
    expect(p.payload.items[0]?.heldFor).toBe('Unfortunately');
    const v = await h.intake.view(p);
    expect(v.text).toContain('The mail says "Unfortunately"');
    expect(v.actions[0]?.map((a) => a.label)).toEqual(['Added', 'No longer', 'Neither']);
    // Write is refused while the question is open.
    const w = await h.web(p._id, { t: 'write' });
    expect(w.refused).toBe(true);
    // Neither: dropped, then Write declines it, and nothing is written.
    await h.web(p._id, { t: 'answer', question: 0, option: 2 });
    const done = await h.web(p._id, { t: 'write' });
    expect(done.notice).toBe('Declined.');
    expect((await h.admin.find(h.feb._id)).listing?.foodProvided).toBeUndefined();
    expect((await h.facts.forEvent(h.feb._id))[0]?.state).toBe('declined');
  });

  it('contradictions: an unsourced value is contradicted; a value from a newer source of yours is not', async () => {
    const h = await setup({ ledgerEmpty: true });
    await seed(() => h.admin.patch(h.feb._id, { capacity: { value: 60 } }));
    h.mail.push(mailOf(h.feb._id, { id: ID(1), text: CAPACITY }));
    const answer = {
      facts: [{ field: 'capacity' as const, span: '50 people', sentence: CAPACITY, message: 0 }],
    };
    const r = await h.pass(stub([answer])).run({ mode: 'report' });
    expect(r.events[0]?.offered[0]?.replaces).toBe('60 (no source)');

    const h2 = await setup();
    // Your note of today said 60: newer than the November mail.
    await declareWrite(
      {
        via: 'note',
        source: { kind: 'note', proposalId: ID(9), quote: '60 people', surface: 'telegram' },
      },
      () => h2.admin.patch(h2.feb._id, { capacity: { value: 60 } }),
    );
    h2.mail.push(mailOf(h2.feb._id, { id: ID(1), text: CAPACITY }));
    const r2 = await h2.pass(stub([answer])).run({ mode: 'report' });
    expect(r2.events[0]?.offered).toEqual([]);
    expect(r2.events[0]?.suppressed[0]?.why).toMatch(
      /rests on your note, 20\d\d-\d\d-\d\d, newer than this mail/,
    );
  });

  it('the cap: over it, facts wait and are offered on the next run, with no model call', async () => {
    const h = await setup({ cap: 1 });
    h.mail.push(mailOf(h.feb._id, { id: ID(1), text: `${CAPACITY} ${UNTIL}` }));
    const s = stub([
      {
        facts: [
          { field: 'capacity', span: '50 people', sentence: CAPACITY, message: 0 },
          { field: 'end_time', span: '21:00', sentence: UNTIL, message: 0 },
        ],
      },
    ]);
    const r1 = await h.pass(s).run({ mode: 'live' });
    expect(r1.events[0]?.offered).toHaveLength(1);
    expect(r1.events[0]?.overCap).toHaveLength(1);
    await h.bot.syncOnce('2026-01-01T00:00:00.000Z');
    expect(h.api.sent).toHaveLength(1);
    const r2 = await h.pass(s).run({ mode: 'live' });
    await h.bot.syncOnce('2026-01-01T00:00:00.000Z');
    // The old message says where it went (an edit does not notify); the proposal is sent again, once.
    expect(h.api.edits.map((e) => e.text)).toEqual([
      'More from your mail about this event: moved to the message below.',
    ]);
    expect(h.api.sent).toHaveLength(2);
    expect(h.api.sent[1]?.text).toContain('2 things from your mail');
    await h.bot.syncOnce('2026-01-01T00:00:00.000Z');
    expect(h.api.sent).toHaveLength(2);
    expect(s.prompts).toHaveLength(1);
    expect(r2.events[0]?.offered).toHaveLength(1);
    const p = (await h.proposals.list())[0];
    if (p?.payload.kind !== 'mail') throw new Error('expected a mail proposal');
    expect(p.payload.items).toHaveLength(2);
    // Added to the open proposal: Telegram sends it again once, the old message says where it went.
    expect(p.payload.announcedAtVersion).toBe(p.version);
  });

  it('underneath: a value set another way closes the item; the event passing lapses it; Write after an unrelated change still writes', async () => {
    const h = await setup();
    h.mail.push(mailOf(h.feb._id, { id: ID(1), text: `${CAPACITY} ${UNTIL}` }));
    await h
      .pass(
        stub([
          {
            facts: [
              { field: 'capacity', span: '50 people', sentence: CAPACITY, message: 0 },
              { field: 'end_time', span: '21:00', sentence: UNTIL, message: 0 },
            ],
          },
        ]),
      )
      .run({ mode: 'live' });
    // You type the end time yourself; and an unrelated field (city) changes.
    await declareWrite(
      { via: 'typed', source: { kind: 'typed', command: 'event set end 21:00' } },
      () => h.admin.patch(h.feb._id, { endTime: '21:00', city: 'Lisbon' }),
    );
    const r = await h.pass(stub([])).run({ mode: 'live' });
    expect(r.events[0]?.closedOnRecord).toBe(1);
    let p = (await h.proposals.list())[0];
    if (p?.payload.kind !== 'mail') throw new Error('expected a mail proposal');
    expect(p.payload.items.find((i) => i.key === 'endTime')?.closed).toBe('on_record');
    const capAt = p.payload.items.findIndex((i) => i.key === 'capacity');
    await h.web(p._id, { t: 'toggle', field: capAt, to: true });
    expect((await h.web(p._id, { t: 'write' })).notice).toBe('Written.');
    expect((await h.admin.find(h.feb._id)).capacity?.value).toBe(50);

    // A second proposal, then the event passes: the sweep lapses it and settles the proposal.
    h.mail.push(mailOf(h.feb._id, { id: ID(2), text: 'Doors open at 18:30.' }));
    await h
      .pass(
        stub([
          {
            facts: [
              { field: 'start_time', span: '18:30', sentence: 'Doors open at 18:30.', message: 0 },
            ],
          },
        ]),
      )
      .run({ mode: 'live' });
    h.clock.now = new Date('2027-02-24T12:00:00Z');
    const r2 = await h.pass(stub([])).run({ mode: 'live' });
    expect(r2.events.find((e) => e.eventId === h.feb._id)?.lapsed).toBe(1);
    p = (await h.proposals.list()).at(-1);
    expect(p?.state).toBe('cancelled');
    expect((await h.facts.forEvent(h.feb._id)).find((f) => f.field === 'startTime')?.state).toBe(
      'lapsed',
    );
  });

  it('a mail proposal does not expire after a day; it refuses taps only once its event has passed', async () => {
    const h = await setup();
    h.mail.push(mailOf(h.feb._id, { id: ID(1), text: CAPACITY }));
    await h
      .pass(
        stub([
          { facts: [{ field: 'capacity', span: '50 people', sentence: CAPACITY, message: 0 }] },
        ]),
      )
      .run({
        mode: 'live',
      });
    const p = (await h.proposals.list())[0];
    if (!p) throw new Error('no proposal');
    h.clock.now = new Date('2027-01-20T10:00:00Z');
    expect((await h.web(p._id, { t: 'toggle', field: 0, to: true })).refused).toBeUndefined();
    h.clock.now = new Date('2027-02-24T10:00:00Z');
    const late = await h.web(p._id, { t: 'toggle', field: 0, to: false });
    expect(late.refused).toBe(true);
    expect(late.notice).toMatch(/Lapsed/);
  });

  it("a confirmation is taken only from the speaker's own stored address", async () => {
    const h = await setup();
    const jeff = await seed(() =>
      h.speakers.insert({
        name: 'Basil Example',
        emails: ['jeff@example.org'],
        handles: {},
        topics: [],
        links: {},
        perEvent: [
          { eventId: h.feb._id, status: 'invited', updatedAt: '2026-12-01T00:00:00.000Z' },
        ],
      }),
    );
    await seed(() => h.admin.patch(h.feb._id, { speakers: [{ speakerId: jeff._id }] }));
    const said = "I'm happy to give the talk in February.";
    h.mail.push(
      mailOf(h.feb._id, {
        id: ID(1),
        text: said,
        from: { address: 'jeff@example.org' },
        contact: { role: 'speaker' },
      }),
      mailOf(h.feb._id, { id: ID(2), text: said }),
    );
    const r = await h
      .pass(
        stub([
          {
            facts: [
              {
                field: 'speaker_confirmed',
                span: 'happy to give the talk',
                sentence: said,
                message: 0,
                speaker: 0,
              },
              {
                field: 'speaker_confirmed',
                span: 'happy to give the talk',
                sentence: said,
                message: 1,
                speaker: 0,
              },
            ],
          },
        ]),
      )
      .run({ mode: 'report' });
    expect(r.events[0]?.offered.map((f) => f.display)).toEqual([
      'Basil Example: confirmed for this event',
    ]);
    expect(r.events[0]?.offered[0]?.sources).toHaveLength(1);
    expect(r.events[0]?.refused[0]?.why).toMatch(/only from Basil Example's own stored address/);
  });

  it('a span not verbatim in the stored body is refused, never offered', async () => {
    const h = await setup();
    h.mail.push(mailOf(h.feb._id, { id: ID(1), text: CAPACITY }));
    const r = await h
      .pass(
        stub([
          {
            facts: [
              {
                field: 'capacity',
                span: '500 people',
                sentence: 'The space can host 500 people.',
                message: 0,
              },
            ],
          },
        ]),
      )
      .run({ mode: 'report' });
    expect(r.events[0]?.offered).toEqual([]);
    expect(r.events[0]?.refused[0]?.why).toMatch(/not verbatim/);
  });
});

describe('M9 addresses: read in code, never by the model', () => {
  it("a venue contact's masked address is offered as the venue's, with the message as source; the model saw [address]", async () => {
    const h = await setup();
    const norvela = await seed(() =>
      h.organisations.insert({ name: 'NORVELA', kind: 'venue', contacts: [], history: [] }),
    );
    await seed(() =>
      h.admin.patch(h.feb._id, { venueOrganisationId: norvela._id, venue: { mode: 'physical' } }),
    );
    const ADDRESS = 'Rua das Flores 1, 1000-001 Lisboa';
    h.mail.push(
      mailOf(h.feb._id, {
        id: ID(1),
        text: 'You will find us here:\n[address]\nSee you then.',
        postalAddresses: [ADDRESS],
      }),
      mailOf(h.feb._id, {
        id: ID(2),
        text: 'Our office:\n[address]',
        from: { address: 'someone@sponsor.example' },
        contact: { name: 'Sam', role: 'sponsor' },
        postalAddresses: ['Avenida da Liberdade 1, 1250-001 Lisboa'],
      }),
    );
    const s = stub([{ facts: [] }]);
    const r = await h.pass(s).run({ mode: 'live' });
    expect(s.prompts[0]).toContain('[address]');
    expect(s.prompts[0]).not.toContain('Flores');
    const feb = r.events.find((e) => e.eventId === h.feb._id);
    expect(feb?.offered.map((f) => f.display)).toEqual([`venue address: ${ADDRESS}`]);
    expect(feb?.refused.map((x) => x.why)).toEqual([
      'an address from a sender who is not a venue contact: not taken',
    ]);
    expect(JSON.stringify(r)).not.toContain('Liberdade');

    const p = (await h.proposals.list())[0];
    if (p?.payload.kind !== 'mail') throw new Error('expected a mail proposal');
    expect(p.payload.items[0]?.sources[0]?.readInCode).toBe(true);
    expect((await h.intake.view(p)).text).toContain(
      `«${ADDRESS}» (an address line, read in code: the model saw [address])`,
    );
    await h.web(p._id, { t: 'toggle', field: 0, to: true });
    expect((await h.web(p._id, { t: 'write' })).notice).toBe('Written.');
    expect((await h.organisations.findById(norvela._id))?.address).toBe(ADDRESS);
    const change = h.organisations.ledger.entries.at(-1)?.changes.find((c) => c.path === 'address');
    expect(change?.source).toEqual({ kind: 'mail', messageId: ID(1), quote: ADDRESS });
  });
});

describe('batches', () => {
  it('at most 12 messages and 20,000 characters per call', () => {
    const m = (i: number, size: number): MailForPass =>
      mailOf(ID(1), { id: ID(i), text: 'x'.repeat(size) });
    expect(batches(Array.from({ length: 25 }, (_, i) => m(i, 10))).map((b) => b.length)).toEqual([
      12, 12, 1,
    ]);
    expect(batches([m(1, 15_000), m(2, 15_000), m(3, 100)]).map((b) => b.length)).toEqual([1, 2]);
  });
});
