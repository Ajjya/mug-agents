import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Pseudonymiser } from '../../src/inbox/anonymise.js';
import { exportGolden } from '../../src/inbox/golden.js';
import { maskPersonalData, redactForTriage, stripUrlQueries } from '../../src/inbox/redact.js';
import { Triager } from '../../src/inbox/triage.js';
import { callStructured, type StructuredCall } from '../../src/llm/structured.js';
import { ignoredTmpDir } from '../support/ignored-tmp.js';
import { inboundInput } from '../support/inbox-fixtures.js';
import { RecordingModel, buildInboxHarness } from '../support/inbox-harness.js';
import {
  FIXTURE_WRITES,
  InMemoryContactsRepository,
  InMemoryExcludedThreadsRepository,
  InMemoryInboundMessagesRepository,
  InMemoryOrganisationsRepository,
  InMemorySpeakersRepository,
} from '../support/in-memory.repositories.js';

/**
 * Review finding: 29 stored messages carried tok=, eid= or mark_sender_as_known= in bodyRedacted, 24 of them
 * Google Calendar mail, and two paths send a stored body to a provider (export-golden's seeding triage, and a
 * Calendar notification without a text/calendar part taking the model route). The redaction that runs in
 * production did nothing to URLs.
 *
 * CALENDAR_STORED is a Calendar notification as the OLD redaction stored it, line for line in the shape of a real
 * stored one (names, ids and tokens are fictional): a Zoom link whose `[email]` placeholder sits inside the URL, a
 * google.com/url redirect wrapping another query, and the two calendar links carrying eid, tok and ctz. The text
 * the provider receives must hold no query parameter at all.
 */
const TOKEN = Buffer.from('organiser@mug-lisbon.pt').toString('base64url');
const EID = Buffer.from('3k9qz7 organiser@mug-lisbon.pt').toString('base64url');
const CALENDAR_STORED = [
  'Winter Meetup & Teapot: sync',
  'Thursday Nov 26, 2026 ⋅ 11am – 11:30am',
  'Central European Time - Lisbon',
  '',
  'Join Zoom Meeting',
  'https://teapot.zoom.us/j/[phone]?pwd=Qm9ndXNQd2QxMjM0NTY3.1&omn=2',
  '',
  'Meeting link',
  `https://www.google.com/url?q=https://teapot.zoom.us/meeting/invitation/register?tk%3D${TOKEN}%26v%3D1&sa=D&source=calendar&usg=AOvVaw0abcdefghijk`,
  '',
  'Join by phone',
  '(PT) [phone]',
  '',
  `View all guest info https://calendar.google.com/calendar/event?action=VIEW&eid=${EID}&tok=${TOKEN}&ctz=Europe%2FLisbon&hl=en&es=1`,
  '',
  `Reply for [email] and view more details https://calendar.google.com/calendar/event?action=VIEW&eid=${EID}&tok=${TOKEN}&ctz=Europe%2FLisbon&hl=en&es=1`,
  `Your attendance is optional. Invitation from Google Calendar: https://calendar.google.com/calendar/ (link: https://calendar.google.com/calendar/r?mark_sender_as_known=${TOKEN})`,
  'Learn more https://support.google.com/calendar/answer/37135#forwarding',
].join('\n');

/** Any query, fragment or `&name=` left in a URL, or any of the parameters the review named, anywhere. */
function leftovers(text: string): string[] {
  const urls = [...text.matchAll(/https?:\/\/\S+/g)].map((m) => m[0]);
  return [
    ...urls.filter((u) => /[?#&]/.test(u)),
    ...[...text.matchAll(/\b(?:tok|eid|ctz|pwd|usg|mark_sender_as_known)=/g)].map((m) => m[0]),
    ...(text.includes(TOKEN) ? ['the token'] : []),
    ...(text.includes(EID) ? ['the event id'] : []),
  ];
}

describe('URL queries are stripped by the ONE redaction every path uses', () => {
  it('the stored notification does carry them (the fixture is the case the review found)', () => {
    expect(leftovers(CALENDAR_STORED).length).toBeGreaterThan(5);
  });

  it('redactForTriage and maskPersonalData strip them, keeping scheme, host and path', () => {
    for (const out of [maskPersonalData(CALENDAR_STORED), redactForTriage(CALENDAR_STORED, 6000)]) {
      expect(leftovers(out)).toEqual([]);
      expect(out).toContain('View all guest info https://calendar.google.com/calendar/event');
      expect(out).toContain('https://teapot.zoom.us/j/[phone]');
      expect(out).toContain('https://support.google.com/calendar/answer/37135');
      expect(out).toContain(
        'Invitation from Google Calendar: https://calendar.google.com/calendar/ (link:',
      );
    }
  });

  it('keeps what closed the URL, and leaves a URL with no query alone', () => {
    expect(stripUrlQueries('see (https://a.pt/x?y=1).')).toBe('see (https://a.pt/x).');
    expect(stripUrlQueries('"https://a.pt/x#frag"')).toBe('"https://a.pt/x"');
    expect(stripUrlQueries('https://a.pt/path/to/page done')).toBe(
      'https://a.pt/path/to/page done',
    );
    // A body stored by an older redaction: `[phone]` inside the query, or the `?` already gone.
    expect(stripUrlQueries('https://x.pt/alerts?trk=ab[phone]_cd&trkEmail=ZZ end')).toBe(
      'https://x.pt/alerts end',
    );
    expect(stripUrlQueries('https://x.pt/posts/[phone]&utm_term=reply or')).toBe(
      'https://x.pt/posts/[phone] or',
    );
  });

  it('is idempotent, so the triager can apply it again to anything stored', () => {
    const once = maskPersonalData(CALENDAR_STORED);
    expect(maskPersonalData(once)).toBe(once);
  });

  it('the anonymiser uses the same function, not a copy of it', () => {
    expect(readFileSync('src/inbox/anonymise.ts', 'utf8')).not.toMatch(/function stripUrlQueries/);
    expect(leftovers(new Pseudonymiser().text(CALENDAR_STORED))).toEqual([]);
  });
});

function recordingTriager(): { model: RecordingModel; triager: Triager } {
  const model = new RecordingModel();
  const call: StructuredCall = (s, prompt, o) =>
    callStructured(s, prompt, o, {
      ladder: [{ provider: 'ollama', model: 'stub-triage' }],
      provider: () => model,
      maxAttempts: 2,
      timeoutMs: 1000,
      logger: { log: () => undefined, warn: () => undefined },
    });
  return { model, triager: new Triager({ call, maxChars: 6000, startAt: 0 }) };
}

describe('no query parameter reaches the provider from a stored Calendar notification', () => {
  it('the triager, which every provider path goes through, re-masks the stored body', async () => {
    const { model, triager } = recordingTriager();
    await triager.run(CALENDAR_STORED, []);
    expect(model.prompts.length).toBeGreaterThan(0);
    for (const p of model.prompts) expect(leftovers(p)).toEqual([]);
    expect(model.prompts[0]).toContain('https://calendar.google.com/calendar/event');
  });

  it('inbox retriage: a Calendar notification with no text/calendar part takes the model route, query-free', async () => {
    const h = buildInboxHarness();
    await h.repos.inbound.insert(
      inboundInput({
        gmailId: 'cal-1',
        threadId: 'cal-t1',
        from: { name: 'Wendeline Gooseberry', address: 'wendeline@teapot-analytics.pt' },
        subject: 'Invitation: Winter Meetup & Teapot: sync',
        bodyText: CALENDAR_STORED,
        bodyRedacted: CALENDAR_STORED,
        hasCalendarPart: false,
      }),
    );
    await h.service.retriage();
    expect(h.model.prompts.length).toBeGreaterThan(0);
    for (const p of h.model.prompts) expect(leftovers(p)).toEqual([]);
  });

  it('export-golden: an untriaged message is seeded by the model, query-free', async () => {
    const { model, triager } = recordingTriager();
    const inbound = new InMemoryInboundMessagesRepository();
    await inbound.insert(
      inboundInput({
        gmailId: 'cal-2',
        bodyText: CALENDAR_STORED,
        bodyRedacted: CALENDAR_STORED,
      }),
    );
    await exportGolden(
      {
        inbound,
        speakers: new InMemorySpeakersRepository(FIXTURE_WRITES),
        organisations: new InMemoryOrganisationsRepository(FIXTURE_WRITES),
        contacts: new InMemoryContactsRepository(),
        excluded: new InMemoryExcludedThreadsRepository(),
        triager,
      },
      { outDir: ignoredTmpDir('golden-url-') },
    );
    expect(model.prompts.length).toBeGreaterThan(0);
    for (const p of model.prompts) expect(leftovers(p)).toEqual([]);
  });
});
