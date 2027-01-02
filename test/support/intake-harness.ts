import { dirname } from 'node:path';
import type { Proposal } from '../../src/domain/proposal.schema.js';
import type { EventSlides } from '../../src/deck/deck-slides.js';
import { EventAdmin } from '../../src/events/event-admin.js';
import type { NoteIntake } from '../../src/events/speaker-intake.js';
import { InMemoryThreadLock } from '../../src/graph/thread-lock.js';
import { Closing } from '../../src/events/closing.js';
import { Publications } from '../../src/events/publications.js';
import { wants } from '../../src/events/readiness.js';
import { loadRecordContext } from '../../src/events/record-context.js';
import { mailToApply, settleMailFacts } from '../../src/intake/mail/settle.js';
import { applyFields, applyNote, type NoteToApply } from '../../src/intake/note/apply.js';
import { ProposalService, type Action } from '../../src/intake/proposal.service.js';
import { writeReceipt, type ReceiptRead } from '../../src/intake/receipt/receipt.js';
import { declareWrite } from '../../src/record/provenance.js';
import { encodeAction, TelegramBot } from '../../src/telegram/bot.js';
import type {
  Keyboard,
  TelegramApi,
  TgMessage,
  TgUpdate,
} from '../../src/telegram/telegram-api.js';
import { ignoredTmpDir } from './ignored-tmp.js';
import {
  InMemoryEventsRepository,
  InMemoryMailFactsRepository,
  InMemoryOrganisationsRepository,
  InMemoryProposalsRepository,
  InMemorySpeakersRepository,
  InMemoryTelegramCursorRepository,
  InMemoryTelegramMessagesRepository,
} from './in-memory.repositories.js';
import { prepareLogo, type LogoRunner } from '../../src/events/logo-image.js';
import { writeLogo } from '../../src/intake/logo.js';

/**
 * M7: the intake service with in-memory stores, and the Telegram transport over it. The record's fakes are built
 * WITHOUT a fixture declaration: every write the service makes must declare itself, as in production. Fixtures are
 * written through `seed`.
 */

export const OWNER = 4242;
export const TZ = 'Europe/Lisbon';
export const NOW = new Date('2026-12-16T10:00:00Z');
export const EPOCH = Math.floor(NOW.getTime() / 1000);

export const NULLS: NoteIntake = {
  event_date: null,
  start_time: null,
  end_time: null,
  city: null,
  venue_name: null,
  venue_address: null,
  venue_contact_name: null,
  online: null,
  capacity: null,
  co_host: null,
  food: null,
  speaker_name: null,
  speaker_confirmed: null,
  talk_duration: null,
  talk_language: null,
  talk_title: null,
  speaker_affiliation: null,
};

export class FakeApi implements TelegramApi {
  sent: { id: number; text: string; keyboard?: Keyboard }[] = [];
  edits: { id: number; text: string; keyboard?: Keyboard }[] = [];
  answers: (string | undefined)[] = [];
  queue: TgUpdate[] = [];
  files = new Map<string, Buffer>();
  next = 100;
  getUpdates(offset: number): Promise<TgUpdate[]> {
    return Promise.resolve(this.queue.filter((u) => u.update_id >= offset));
  }
  sendMessage(_chat: number, text: string, keyboard?: Keyboard) {
    const id = this.next++;
    this.sent.push({ id, text, ...(keyboard ? { keyboard } : {}) });
    return Promise.resolve({ message_id: id });
  }
  editMessageText(_c: number, id: number, text: string, keyboard?: Keyboard) {
    this.edits.push({ id, text, ...(keyboard ? { keyboard } : {}) });
    return Promise.resolve();
  }
  answerCallbackQuery(_id: string, text?: string) {
    this.answers.push(text);
    return Promise.resolve();
  }
  downloadFile(fileId: string): Promise<Buffer> {
    const f = this.files.get(fileId);
    return f ? Promise.resolve(f) : Promise.reject(new Error('no such file'));
  }
  /** The last text the organiser can see: the latest send or edit. */
  last(): string {
    const all = [...this.sent.map((s) => s.text), ...this.edits.map((e) => e.text)];
    return this.edits.at(-1)?.text ?? all.at(-1) ?? '';
  }
  /** What one message shows now: its latest edit, or what was sent. */
  shows(id: number): { text: string; keyboard?: Keyboard } | undefined {
    return [...this.edits].reverse().find((e) => e.id === id) ?? this.sent.find((s) => s.id === id);
  }
}

export const msg = (
  updateId: number,
  text: string,
  chatId = OWNER,
  extra: object = {},
): TgUpdate => ({
  update_id: updateId,
  message: {
    message_id: updateId,
    date: EPOCH,
    chat: { id: chatId, type: 'private' },
    from: { id: chatId },
    text,
    ...extra,
  },
});

export const message = (
  updateId: number,
  text: string | undefined,
  over: Partial<TgMessage> = {},
): TgMessage => ({
  message_id: updateId,
  date: EPOCH,
  chat: { id: OWNER, type: 'private' },
  from: { id: OWNER },
  ...(text === undefined ? {} : { text }),
  ...over,
});

export const tapData = (updateId: number, data: string, fromId = OWNER): TgUpdate => ({
  update_id: updateId,
  callback_query: {
    id: `q${String(updateId)}`,
    from: { id: fromId },
    message: { message_id: 1, chat: { id: fromId, type: 'private' } },
    data,
  },
});

export const SEED = { via: 'seed', source: { kind: 'seed', file: 'test fixture' } } as const;
export const seed = <T>(fn: () => Promise<T>): Promise<T> => declareWrite(SEED, fn);

export interface IntakeOptions {
  extraction?: NoteIntake;
  now?: Date;
  /** What reading a receipt file returns (no model, no osascript). */
  receipt?: ReceiptRead;
  /** What draws a vector logo. None by default: a PNG or a JPEG needs none. */
  logoRunner?: LogoRunner;
}

export async function buildIntake(o: IntakeOptions = {}) {
  const now = o.now ?? NOW;
  const root = dirname(ignoredTmpDir('intake-'));
  const events = new InMemoryEventsRepository();
  const organisations = new InMemoryOrganisationsRepository();
  const speakers = new InMemorySpeakersRepository();
  const proposals = new InMemoryProposalsRepository();
  const facts = new InMemoryMailFactsRepository();
  const admin = new EventAdmin(events, 'Europe/Lisbon');
  const clock = { now };
  const feb = await seed(() =>
    admin.create({
      title: 'Vector search in production',
      phase: 'planning',
      date: '2027-02-23T18:30:00.000Z',
      coHostOrganisationIds: [],
      agenda: [],
      notes: 'NORVELA offered the room',
    }),
  );
  const extracted: string[] = [];
  const applied: NoteToApply[] = [];
  const logs: string[] = [];
  const read: string[] = [];
  const readOpts: ({ sentAsPhoto?: boolean } | undefined)[] = [];
  const intake = new ProposalService({
    proposals,
    world: {
      events: () => admin.list(),
      event: (id) => admin.find(id),
      organisations: async () => (await organisations.findMany({ limit: 200 })).items,
      speakers: async () => (await speakers.findMany({ limit: 200 })).items,
      missing: () => Promise.resolve('missing report'),
      wants: async (e) =>
        wants(
          await loadRecordContext(e, {
            organisations,
            speakers,
            contacts: () => Promise.resolve([]),
            organiser: { name: 'Organiser', email: 'organiser@example.org' },
            timeZone: TZ,
            missingFiles: () => [],
          }),
          clock.now,
        ),
    },
    admin,
    extract: (t) => {
      extracted.push(t);
      return Promise.resolve(o.extraction ?? NULLS);
    },
    applyNote: async (n) => {
      applied.push(n);
      return await applyNote(n, {
        admin,
        organisations,
        speakers,
        timeZone: TZ,
        now: () => now,
        root,
      });
    },
    readReceipt: (abs, opts) => {
      read.push(abs);
      readOpts.push(opts);
      return Promise.resolve(o.receipt ?? { read: 'unread', flags: ['no reading in this test'] });
    },
    writeReceipt: (id, payload, event) => writeReceipt(id, payload, event, { admin, root }),
    applyMail: (input) =>
      applyFields(mailToApply(input), {
        admin,
        organisations,
        speakers,
        timeZone: TZ,
        now: () => clock.now,
      }),
    settleMailFacts: (outcomes) => settleMailFacts(facts, outcomes, () => clock.now),
    prepareLogo: (bytes) =>
      prepareLogo(bytes, o.logoRunner ?? (() => Promise.reject(new Error('no renderer here')))),
    writeLogo: (id, payload, surface) =>
      writeLogo(id, payload, surface, { organisations, root, now: () => clock.now }),
    lock: new InMemoryThreadLock(),
    timeZone: TZ,
    now: () => clock.now,
    log: (l) => logs.push(l),
    root,
  });
  /** What the deck's folder holds; a test may put slides here. */
  const slides: EventSlides = { images: [], problem: null, deck: null };
  const publications = new Publications({
    slides: () => Promise.resolve(slides),
    admin,
    context: (e) =>
      loadRecordContext(e, {
        organisations,
        speakers,
        contacts: () => Promise.resolve([]),
        organiser: { name: 'Organiser', email: 'organiser@example.org' },
        timeZone: TZ,
        missingFiles: () => [],
      }),
    now: () => clock.now,
    root,
  });
  const api = new FakeApi();
  const cursor = new InMemoryTelegramCursorRepository();
  const messages = new InMemoryTelegramMessagesRepository();
  const bot = new TelegramBot({
    api,
    cursor,
    messages,
    intake,
    publications,
    closing: new Closing({ admin, timeZone: TZ, now: () => clock.now }),
    ownerChatId: OWNER,
    now: () => now,
    log: (l) => logs.push(l),
  });
  const all = async (): Promise<Proposal[]> => await proposals.list();
  /** The callback data of `action` on proposal `id`, at the version it has now: what its button carries. */
  const cb = async (id: string, action: Action): Promise<string> =>
    encodeAction(id, action, (await proposals.findById(id))?.version ?? 0);
  const tap = async (updateId: number, id: string, action: Action, from = OWNER): Promise<void> => {
    await bot.handle(tapData(updateId, await cb(id, action), from));
  };
  /** The page's action: the same service call, at the version the page shows. */
  const web = async (id: string, action: Action) =>
    await intake.act(id, action, (await proposals.findById(id))?.version ?? 0, 'web');
  return {
    readOpts,
    facts,
    clock,
    intake,
    slides,
    publications,
    bot,
    api,
    cursor,
    messages,
    proposals,
    events,
    organisations,
    speakers,
    admin,
    feb,
    extracted,
    applied,
    logs,
    read,
    root,
    all,
    cb,
    tap,
    web,
  };
}
