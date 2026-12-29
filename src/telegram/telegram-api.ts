/**
 * M6: the few Bot API calls the intake needs, over HTTPS with long polling (getUpdates), or (M10) through the relay
 * on Cloudflare, which receives the webhook. The Mac never listens on a public address. The token is a secret: it is in the URL of every call, so no error, log line or message ever carries
 * the URL; errors name the method and Telegram's own description only.
 */

export interface TgChat {
  id: number;
  type: string;
}
export interface TgMessage {
  message_id: number;
  date: number;
  chat: TgChat;
  from?: { id: number; is_bot?: boolean };
  text?: string;
  /** A reply: the message it answers (a reply to the title prompt is the title). */
  reply_to_message?: { message_id: number };
  /** M7: a photo (several sizes, largest last) or a file: a receipt. */
  photo?: TgPhotoSize[];
  document?: TgDocument;
  caption?: string;
  /** Any of these makes the message something other than a note or a receipt. */
  voice?: unknown;
  audio?: unknown;
  video?: unknown;
  sticker?: unknown;
  location?: unknown;
  contact?: unknown;
}
export interface TgPhotoSize {
  file_id: string;
  file_size?: number;
  width?: number;
  height?: number;
}
export interface TgDocument {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}
export interface TgCallbackQuery {
  id: string;
  from: { id: number };
  message?: { message_id: number; chat: TgChat };
  data?: string;
}
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

export interface InlineButton {
  text: string;
  callback_data: string;
}
export type Keyboard = InlineButton[][];

export interface TelegramApi {
  /** Long poll: waits up to `timeoutSeconds` for updates from `offset` on. */
  getUpdates(offset: number, timeoutSeconds: number): Promise<TgUpdate[]>;
  sendMessage(chatId: number, text: string, keyboard?: Keyboard): Promise<{ message_id: number }>;
  editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    keyboard?: Keyboard,
  ): Promise<void>;
  answerCallbackQuery(id: string, text?: string): Promise<void>;
  /** M7: a file the owner sent (a receipt), its bytes. Telegram serves files of up to 20 MB to a bot. */
  downloadFile(fileId: string): Promise<Buffer>;
}

/** M10: what getWebhookInfo says. An empty url means no webhook: long polling. */
export interface WebhookInfo {
  url: string;
  pending_update_count: number;
  /** Unix time of the most recent error delivering an update to the webhook. */
  last_error_date?: number;
  last_error_message?: string;
}

/** M10: the webhook calls, made only from this Mac (the relay never holds the bot token). */
export interface TelegramWebhookApi {
  getWebhookInfo(): Promise<WebhookInfo>;
  setWebhook(o: { url: string; secretToken: string }): Promise<void>;
  /** Never drops pending updates: they stay for getUpdates. */
  deleteWebhook(): Promise<void>;
}

/** The update types the bot reads, for getUpdates and for the webhook alike: nothing else is delivered or held. */
export const ALLOWED_UPDATES = ['message', 'edited_message', 'callback_query'];

export class TelegramApiError extends Error {
  constructor(
    public readonly method: string,
    detail: string,
  ) {
    super(`Telegram ${method}: ${detail}`);
    this.name = 'TelegramApiError';
  }
}

/** Telegram allows 4096 characters in a message. */
export const MAX_MESSAGE = 4000;
const clip = (t: string): string => (t.length > MAX_MESSAGE ? `${t.slice(0, MAX_MESSAGE)}…` : t);

export class HttpTelegramApi implements TelegramApi, TelegramWebhookApi {
  constructor(
    private readonly token: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private async call<T>(
    method: string,
    body: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchFn(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      // A network error's message can quote the URL, and the URL holds the token: neither is passed on.
      const name = err instanceof Error ? err.name : 'error';
      throw new TelegramApiError(method, `request failed (${name})`);
    }
    let json: { ok?: boolean; result?: T; description?: string };
    try {
      json = (await res.json()) as typeof json;
    } catch {
      throw new TelegramApiError(method, `HTTP ${String(res.status)}, not JSON`);
    }
    if (!json.ok || json.result === undefined)
      throw new TelegramApiError(
        method,
        `${String(res.status)} ${(json.description ?? 'no description').replaceAll(this.token, '[token]')}`,
      );
    return json.result;
  }

  async getUpdates(offset: number, timeoutSeconds: number): Promise<TgUpdate[]> {
    return await this.call<TgUpdate[]>(
      'getUpdates',
      {
        offset,
        timeout: timeoutSeconds,
        allowed_updates: ALLOWED_UPDATES,
      },
      (timeoutSeconds + 15) * 1000,
    );
  }

  async sendMessage(
    chatId: number,
    text: string,
    keyboard?: Keyboard,
  ): Promise<{ message_id: number }> {
    return await this.call<{ message_id: number }>('sendMessage', {
      chat_id: chatId,
      text: clip(text),
      ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    });
  }

  async editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    keyboard?: Keyboard,
  ): Promise<void> {
    await this.call<unknown>('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: clip(text),
      reply_markup: { inline_keyboard: keyboard ?? [] },
    });
  }

  async downloadFile(fileId: string): Promise<Buffer> {
    const f = await this.call<{ file_path?: string; file_size?: number }>('getFile', {
      file_id: fileId,
    });
    if (!f.file_path) throw new TelegramApiError('getFile', 'no file path (larger than 20 MB?)');
    let res: Response;
    try {
      res = await this.fetchFn(`https://api.telegram.org/file/bot${this.token}/${f.file_path}`, {
        signal: AbortSignal.timeout(120_000),
      });
    } catch (err) {
      // The URL holds the token: it is never passed on.
      throw new TelegramApiError(
        'file',
        `request failed (${err instanceof Error ? err.name : 'error'})`,
      );
    }
    if (!res.ok) throw new TelegramApiError('file', `HTTP ${String(res.status)}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async getWebhookInfo(): Promise<WebhookInfo> {
    return await this.call<WebhookInfo>('getWebhookInfo', {});
  }

  async setWebhook(o: { url: string; secretToken: string }): Promise<void> {
    await this.call<unknown>('setWebhook', {
      url: o.url,
      secret_token: o.secretToken,
      // One at a time: the relay receives them in order.
      max_connections: 1,
      allowed_updates: ALLOWED_UPDATES,
      drop_pending_updates: false,
    });
  }

  async deleteWebhook(): Promise<void> {
    await this.call<unknown>('deleteWebhook', { drop_pending_updates: false });
  }

  async answerCallbackQuery(id: string, text?: string): Promise<void> {
    await this.call<unknown>('answerCallbackQuery', {
      callback_query_id: id,
      ...(text ? { text } : {}),
    });
  }
}
