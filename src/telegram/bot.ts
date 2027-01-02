import { isSettled, type Proposal } from '../domain/proposal.schema.js';
import type { Closing } from '../events/closing.js';
import type { Publications } from '../events/publications.js';
import type { ProposalService, View, Action } from '../intake/proposal.service.js';
import type {
  TelegramCursorStore,
  TelegramMessagesStore,
} from '../repositories/telegram.repository.js';
import type {
  Keyboard,
  TelegramApi,
  TgCallbackQuery,
  TgMessage,
  TgUpdate,
} from './telegram-api.js';
import { isPurpose } from '../domain/organisation-logo.js';
import { isLogoCaption } from '../intake/logo.js';

/**
 * M6, as a transport (M7). The note pipeline is the intake's ProposalService (src/intake/): this class polls Telegram,
 * forwards what the owner sends to the service, and shows the service's view of each proposal, with its buttons. It
 * holds no logic of its own and writes nothing to the record itself.
 *
 * What stays here is Telegram's own: long polling and its cursor, the owner check, which message shows which
 * proposal, turning a view's actions into callback data and back, and the sync loop that edits a message when its
 * proposal changed on the page (or sends one for a note written there).
 *
 * Updates are handled one at a time and the cursor moves past each only after it is handled, so a restart handles an
 * update again rather than losing it. The service makes that safe: a note is one proposal per update.
 */

interface BotDeps {
  api: TelegramApi;
  cursor: TelegramCursorStore;
  messages: TelegramMessagesStore;
  intake: ProposalService;
  /** "The February announcement is published, <url>": marked at once, no proposal. */
  publications: Pick<Publications, 'typed'>;
  /** "Close the 4 November event", "open the 4 November event": done at once, no proposal. */
  closing: Pick<Closing, 'typed'>;
  ownerChatId: number;
  now: () => Date;
  /** Counts and states only: never the text of a note. */
  log: (line: string) => void;
}

/** Telegram keeps updates for 24 hours: a longer gap may have lost notes. */
const TELEGRAM_RETENTION_MS = 24 * 3_600_000;

const HELP = [
  'Write a note after agreeing something with a venue, a speaker or a partner: one message, any wording.',
  'Send a receipt as a photo or a file: it becomes an expense line once you confirm it.',
  'Send a speaker\'s photo with the note about them as its caption (or just "photo of ..."): it goes on their talk.',
  'Send an organisation\'s logo with "<organisation> logo for the main slide" as its caption, in the same message, as a file (SVG, PDF, PNG or JPEG): it goes on that slide of the events they co-host. The talk slides take two more, "<organisation> logo for a dark background" (light letters) and "... for a light background" (dark letters). A venue\'s logo, "<organisation> venue logo", goes on the opening of every event held there. If the caption does not say what it is for, I ask.',
  'Say who gives which talk by its number: "talk 2, speakers Ana Ferreira and Bea Two".',
  'I find the event it is about, show each fact beside the words it came from, and write only what you confirm.',
  'The same notes, with the same buttons, are on the page (http://127.0.0.1:3000).',
  'Published a post, or the Luma page, yourself? Say so with its link: "the February announcement is published, https://...". I mark it at once, with no buttons.',
  'Done with an event that has happened? "close the 4 November event". Nothing more is asked for it, and nothing is deleted. "open the 4 November event" undoes it.',
  '',
  '/events: upcoming events',
  '/missing <n>: what event n still needs (numbers from /events)',
  '/cancel: stop waiting for a new event title',
].join('\n');

export const PHOTO_HINT =
  'Sending a receipt as a file, not a photo, keeps its quality, and it reads better.';

// ---- callback data: an action, the proposal and the version it was shown at --------------------------------

/** `f:<id>:<field>:<0|1>:<version>`. Telegram allows 64 bytes; the longest is about 40. */
export function encodeAction(id: string, a: Action, version: number): string {
  const v = String(version);
  switch (a.t) {
    case 'toggle':
      return `f:${id}:${String(a.field)}:${a.to ? '1' : '0'}:${v}`;
    case 'answer':
      return `a:${id}:${String(a.question)}:${String(a.option)}:${v}`;
    case 'yes':
      return `y:${id}:${String(a.candidate)}:${v}`;
    case 'no':
      return `x:${id}:${String(a.candidate)}:${v}`;
    case 'date':
      return `d:${id}:${String(a.choice)}:${v}`;
    case 'confirm':
      return `k:${id}:${a.to ? '1' : '0'}:${v}`;
    case 'other':
      return `o:${id}:${v}`;
    case 'new':
      return `n:${id}:${v}`;
    case 'write':
      return `w:${id}:${v}`;
    case 'save':
      return `s:${id}:${a.purpose}:${v}`;
    case 'cancel':
      return `c:${id}:${v}`;
    case 'title':
      throw new Error('a title is typed, never a button');
  }
}

export function decodeAction(
  data: string,
): { id: string; action: Action; version: number } | undefined {
  const parts = data.split(':');
  const [code, id] = parts;
  const version = Number(parts.at(-1));
  if (!code || !id || !/^[0-9a-f]{24}$/i.test(id) || !Number.isInteger(version)) return undefined;
  const n = (i: number): number => Number(parts[i]);
  const ok = (a: Action): { id: string; action: Action; version: number } => ({
    id,
    action: a,
    version,
  });
  switch (code) {
    case 'f':
      return parts.length === 5
        ? ok({ t: 'toggle', field: n(2), to: parts[3] === '1' })
        : undefined;
    case 'a':
      return parts.length === 5 ? ok({ t: 'answer', question: n(2), option: n(3) }) : undefined;
    case 'y':
      return parts.length === 4 ? ok({ t: 'yes', candidate: n(2) }) : undefined;
    case 'x':
      return parts.length === 4 ? ok({ t: 'no', candidate: n(2) }) : undefined;
    case 'd':
      return parts.length === 4 ? ok({ t: 'date', choice: n(2) }) : undefined;
    case 'k':
      return parts.length === 4 ? ok({ t: 'confirm', to: parts[2] === '1' }) : undefined;
    case 'o':
      return parts.length === 3 ? ok({ t: 'other' }) : undefined;
    case 'n':
      return parts.length === 3 ? ok({ t: 'new' }) : undefined;
    case 'w':
      return parts.length === 3 ? ok({ t: 'write' }) : undefined;
    case 's':
      return parts.length === 4 && isPurpose(parts[2])
        ? ok({ t: 'save', purpose: parts[2] })
        : undefined;
    case 'c':
      return parts.length === 3 ? ok({ t: 'cancel' }) : undefined;
    default:
      return undefined;
  }
}

function keyboardOf(view: View): Keyboard {
  return view.actions.map((row) =>
    row.map((b) => ({
      text: b.label,
      callback_data: encodeAction(view.id, b.action, view.version),
    })),
  );
}

export class TelegramBot {
  constructor(private readonly d: BotDeps) {}

  // ---- polling ------------------------------------------------------------------------------------------

  /**
   * At start: a gap of more than a day may have lost notes; and proposals left mid-read are read again. Through the
   * relay (M10) a gap loses nothing (the relay holds what arrived), so the warning is not given.
   */
  async startupCheck(o: { relay?: boolean } = {}): Promise<void> {
    const c = await this.d.cursor.get();
    if (c && !o.relay) {
      const gap = this.d.now().getTime() - new Date(c.lastPolledAt).getTime();
      if (gap > TELEGRAM_RETENTION_MS) {
        const line = `I was off from ${c.lastPolledAt.slice(0, 16).replace('T', ' ')} UTC, more than 24 hours. Telegram keeps notes for 24 hours: anything sent before ${new Date(this.d.now().getTime() - TELEGRAM_RETENTION_MS).toISOString().slice(0, 16).replace('T', ' ')} UTC may be lost. Send those again.`;
        this.d.log('telegram: offline for more than 24 hours; notes from the gap may be lost');
        await this.d.api.sendMessage(this.d.ownerChatId, line);
      }
    }
    await this.d.intake.resumeStuck();
  }

  /** One long poll. Returns how many updates were handled. */
  async pollOnce(timeoutSeconds: number): Promise<number> {
    const offset = (await this.d.cursor.get())?.offset ?? 0;
    const updates = await this.d.api.getUpdates(offset, timeoutSeconds);
    for (const u of updates) await this.receive(u);
    if (updates.length === 0) await this.d.cursor.advance(offset, this.d.now());
    return updates.length;
  }

  /**
   * One update, from long polling or the relay: handled, then the cursor moves past it (never backwards, so an older
   * update left in the relay does not move it back). A failure is logged and the update is not tried again.
   */
  async receive(u: TgUpdate): Promise<void> {
    try {
      await this.handle(u);
    } catch (err) {
      this.d.log(`telegram: update ${String(u.update_id)} failed: ${errorName(err)}`);
    }
    await this.d.cursor.advance(u.update_id + 1, this.d.now());
  }

  /**
   * The other surface's changes, shown here: a proposal with no message yet (written on the page) gets one; a
   * proposal whose message shows an older version is edited (settled on the page: its buttons go). Returns the time
   * to ask from next.
   */
  async syncOnce(since: string): Promise<string> {
    const started = this.d.now().toISOString();
    // A little overlap: a change written while the last sync ran is not missed.
    const from = new Date(new Date(since).getTime() - 5_000).toISOString();
    // One left at "Writing..." by a process that died is settled first, so it is redrawn below.
    await this.d.intake.settleStopped().catch((err: unknown) => {
      this.d.log(`telegram: settling a stopped write failed: ${errorName(err)}`);
    });
    for (const p of await this.d.intake.changedSince(from)) {
      try {
        const row = await this.d.messages.forProposal(p._id);
        if (!row) {
          // A proposal made on the page, or by the daily mail pass: the bot speaks first.
          if ((p.origin.surface === 'web' || p.origin.surface === 'mail') && !isSettled(p))
            await this.show(p, true);
          continue;
        }
        const announced = p.payload.kind === 'mail' ? p.payload.announcedAtVersion : undefined;
        if (announced !== undefined && row.renderedVersion < announced && !isSettled(p)) {
          // M9: the mail pass added items. An edit does not notify, so the old message says where it went, and the
          // proposal is sent again, once.
          await this.d.api.editMessageText(
            this.d.ownerChatId,
            row.messageId,
            'More from your mail about this event: moved to the message below.',
          );
          await this.show(p, true);
          continue;
        }
        if (row.renderedVersion < p.version) await this.show(p);
      } catch (err) {
        this.d.log(`telegram: sync of a proposal failed: ${errorName(err)}`);
      }
    }
    return started;
  }

  /**
   * The daily run's question: each proposal still unanswered is sent again, whole, with its buttons, and its old
   * message says where it went. `except`: made by this very run. One never shown yet is the sync loop's to send.
   */
  async askAgain(except: readonly string[] = []): Promise<number> {
    let asked = 0;
    for (const p of await this.d.intake.unanswered()) {
      const row = await this.d.messages.forProposal(p._id);
      if (!row || except.includes(p._id)) continue;
      await this.show(p, true);
      asked++;
      await this.d.api
        .editMessageText(
          this.d.ownerChatId,
          row.messageId,
          'Still waiting for your answer: moved to the message below.',
        )
        .catch((err: unknown) => {
          // The old message may be deleted. The question has been asked, which is what counts.
          this.d.log(`telegram: an old message was not updated: ${errorName(err)}`);
        });
    }
    return asked;
  }

  // ---- routing ------------------------------------------------------------------------------------------

  private isOwner(chat: { id: number; type: string } | undefined, fromId?: number): boolean {
    return (
      chat !== undefined &&
      chat.type === 'private' &&
      chat.id === this.d.ownerChatId &&
      (fromId === undefined || fromId === this.d.ownerChatId)
    );
  }

  async handle(u: TgUpdate): Promise<void> {
    if (u.callback_query) {
      const q = u.callback_query;
      if (!this.isOwner(q.message?.chat, q.from.id)) return;
      await this.onButton(q);
      return;
    }
    const m = u.message ?? u.edited_message;
    if (!m || !this.isOwner(m.chat, m.from?.id) || m.from?.is_bot) return;
    if (u.edited_message) {
      await this.say('Edited notes are not read: send it again as a new message.');
      return;
    }
    if (m.photo !== undefined || m.document !== undefined) {
      await this.onReceipt(u.update_id, m);
      return;
    }
    if (m.text === undefined) {
      await this.say('Text, a photo or a file only.');
      return;
    }
    const text = m.text.trim();
    if (text.startsWith('/')) {
      await this.command(text);
      return;
    }
    // Before the title: a sentence with a link that says a post is out is neither a title nor a note.
    const answer = (await this.closed(text)) ?? (await this.published(m, text));
    if (answer !== undefined) {
      await this.say(answer);
      return;
    }
    // A title asked here: the next message is the title when the prompt is the newest message, or a reply to it.
    const waiting = await this.d.intake.awaitingTitleOn('telegram');
    if (waiting) {
      const row = await this.d.messages.forProposal(waiting._id);
      const newest = await this.d.messages.newest();
      const replyTo = m.reply_to_message?.message_id;
      const isTitle =
        row !== null &&
        (replyTo !== undefined ? replyTo === row.messageId : newest?.messageId === row.messageId);
      if (isTitle) {
        const r = await this.d.intake.act(
          waiting._id,
          { t: 'title', title: text },
          waiting.version,
          'telegram',
        );
        if (r.notice && r.refused) await this.say(r.notice);
        if (r.proposal) await this.show(r.proposal, true);
        return;
      }
      // Today's rule, kept for a title asked here: a new note stops waiting for it.
      const r = await this.d.intake.act(waiting._id, { t: 'cancel' }, waiting.version, 'telegram');
      if (r.proposal) await this.show(r.proposal);
    }
    await this.onNote(u.update_id, m, text);
  }

  /** Its write has no message with buttons to come back to, so a failure is said, not only logged. */
  private async published(m: TgMessage, text: string): Promise<string | undefined> {
    try {
      return await this.d.publications.typed(text, new Date(m.date * 1000).toISOString());
    } catch (err) {
      this.d.log(`telegram: marking an output published failed: ${errorName(err)}`);
      return 'I could not save that it is published. Send it again in a minute.';
    }
  }

  private async closed(text: string): Promise<string | undefined> {
    try {
      return await this.d.closing.typed(text);
    } catch (err) {
      this.d.log(`telegram: closing or opening an event failed: ${errorName(err)}`);
      return 'I could not save that. Send it again in a minute.';
    }
  }

  private async say(text: string): Promise<number> {
    return (await this.d.api.sendMessage(this.d.ownerChatId, text)).message_id;
  }

  // ---- commands -----------------------------------------------------------------------------------------

  private async command(text: string): Promise<void> {
    const [cmd, arg] = text.split(/\s+/, 2);
    switch (cmd?.replace(/@.*$/, '')) {
      case '/events': {
        const list = await this.d.intake.upcoming();
        await this.say(
          list.length === 0
            ? 'No upcoming events.'
            : list.map((e, i) => `${String(i + 1)}. ${this.d.intake.label(e)}`).join('\n'),
        );
        return;
      }
      case '/missing': {
        const n = Number(arg);
        const out = Number.isInteger(n) ? await this.d.intake.missing(n) : undefined;
        await this.say(out ?? 'Which one? /missing <n>, with n from /events.');
        return;
      }
      case '/cancel': {
        const waiting = await this.d.intake.awaitingTitleOn('telegram');
        if (!waiting) {
          await this.say('Nothing is waiting.');
          return;
        }
        const r = await this.d.intake.act(
          waiting._id,
          { t: 'cancel' },
          waiting.version,
          'telegram',
        );
        if (r.proposal) await this.show(r.proposal);
        await this.say('Cancelled: no event created, nothing written.');
        return;
      }
      default:
        await this.say(HELP);
    }
  }

  // ---- a note, a receipt --------------------------------------------------------------------------------

  private async onNote(
    updateId: number,
    m: TgMessage,
    text: string,
    photo?: Buffer,
  ): Promise<void> {
    const r = await this.d.intake.submitNote({
      text,
      surface: 'telegram',
      origin: { surface: 'telegram', updateId, chatId: m.chat.id, messageId: m.message_id },
      receivedAt: new Date(m.date * 1000).toISOString(),
      ...(photo ? { photo } : {}),
    });
    if (r.refusal) {
      await this.say(r.refusal);
      return;
    }
    if (!r.proposal) return;
    // The same update handled again (a restart): its proposal is already shown.
    if (await this.d.messages.forProposal(r.proposal._id)) return;
    const p = (await this.d.intake.process(r.proposal._id)) ?? r.proposal;
    await this.show(p);
  }

  private async onReceipt(updateId: number, m: TgMessage): Promise<void> {
    const photo = m.photo?.at(-1);
    const fileId = photo?.file_id ?? m.document?.file_id;
    if (!fileId) return;
    const size = photo?.file_size ?? m.document?.file_size;
    if (size !== undefined && size > 20 * 1024 * 1024) {
      await this.say(
        'Larger than 20 MB: Telegram does not give it to a bot. Send a smaller photo or the PDF.',
      );
      return;
    }
    const origin = {
      surface: 'telegram' as const,
      updateId,
      chatId: m.chat.id,
      messageId: m.message_id,
    };
    const caption = m.caption?.trim() ?? '';
    const picture = m.photo !== undefined || /^image\//.test(m.document?.mime_type ?? '');
    const speaker = picture && caption !== '' && (await this.d.intake.isSpeakerPhoto(caption));
    const logo = isLogoCaption(caption);
    if (
      !logo &&
      !speaker &&
      m.photo !== undefined &&
      (await this.d.cursor.firstPhotoHint(this.d.now()))
    )
      await this.say(PHOTO_HINT);
    let bytes: Buffer;
    try {
      bytes = await this.d.api.downloadFile(fileId);
    } catch (err) {
      this.d.log(`telegram: a file could not be fetched: ${errorName(err)}`);
      await this.say('I could not fetch that file from Telegram. Send it again.');
      return;
    }
    if (logo) {
      const r = await this.d.intake.submitLogo({
        bytes,
        caption,
        surface: 'telegram',
        origin,
        receivedAt: new Date(m.date * 1000).toISOString(),
        ...(m.photo !== undefined ? { sentAsPhoto: true } : {}),
      });
      const problem = r.refusal ?? r.notSaved;
      if (problem) await this.say(problem);
      if (r.proposal && !(await this.d.messages.forProposal(r.proposal._id)))
        await this.show(r.proposal);
      return;
    }
    if (speaker) {
      await this.onNote(updateId, m, caption, bytes);
      return;
    }
    const r = await this.d.intake.submitReceipt({
      bytes,
      surface: 'telegram',
      origin,
      receivedAt: new Date(m.date * 1000).toISOString(),
      ...(m.document?.file_name ? { originalName: m.document.file_name } : {}),
      sentAs: m.photo !== undefined ? 'photo' : 'file',
      ...(photo?.width && photo.height
        ? { photoSize: { width: photo.width, height: photo.height } }
        : {}),
    });
    if (r.refusal) {
      await this.say(r.refusal);
      return;
    }
    if (!r.proposal) return;
    if (await this.d.messages.forProposal(r.proposal._id)) return;
    const p = (await this.d.intake.process(r.proposal._id)) ?? r.proposal;
    await this.show(p);
  }

  /** The proposal's one message: sent the first time, edited after. Records the version it shows. */
  private async show(p: Proposal, fresh = false): Promise<void> {
    const view = await this.d.intake.view(p);
    const text = this.withOrigin(p, view.text);
    const keyboard = view.settled ? undefined : keyboardOf(view);
    const row = await this.d.messages.forProposal(p._id);
    if (row && !fresh) {
      await this.d.api.editMessageText(this.d.ownerChatId, row.messageId, text, keyboard);
      await this.d.messages.shown(p._id, row.messageId, p.version);
      return;
    }
    const sent = await this.d.api.sendMessage(this.d.ownerChatId, text, keyboard);
    await this.d.messages.shown(p._id, sent.message_id, p.version);
  }

  /** A note or a receipt that arrived on the page is shown here with what it was. */
  private withOrigin(p: Proposal, text: string): string {
    if (p.origin.surface !== 'web') return text;
    const at = new Date(p.payload.receivedAt).toISOString().slice(0, 16).replace('T', ' ');
    if (p.payload.kind === 'mail' || p.payload.kind === 'logo') return text;
    const what =
      p.payload.kind === 'note'
        ? `Note from the page, ${at} UTC: «${p.payload.text}»`
        : `Receipt from the page, ${at} UTC${p.payload.originalName ? `: ${p.payload.originalName}` : ''}`;
    return `${what}\n\n${text}`;
  }

  // ---- buttons ------------------------------------------------------------------------------------------

  private async onButton(q: TgCallbackQuery): Promise<void> {
    const decoded = decodeAction(q.data ?? '');
    if (!decoded) {
      await this.d.api.answerCallbackQuery(q.id, 'Unknown note.');
      return;
    }
    const r = await this.d.intake.act(decoded.id, decoded.action, decoded.version, 'telegram');
    if (r.proposal) {
      const row = await this.d.messages.forProposal(r.proposal._id);
      // Redraw when anything changed, or when this message shows an older version than the proposal has.
      if (!r.refused || !row || row.renderedVersion < r.proposal.version)
        await this.show(r.proposal);
    }
    await this.d.api.answerCallbackQuery(q.id, r.notice);
    if (r.tell) await this.say(r.tell);
  }
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'error';
}
