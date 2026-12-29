import libmime from 'libmime';
import { z } from 'zod';
import type { HistoryFolderCursor } from '../domain/inbox.schema.js';
import { readAddressHeader } from './address-header.js';
import {
  toFullMessage,
  toMetadata,
  toStructure,
  type RawMessage,
  type RawPart,
} from './canonical.js';
import { isForbiddenFolder } from './folders.js';
import { GmailApiError, type GmailHttp, HttpGmail } from './gmail-api.http.js';
import { sanitizeTransportError } from './gmail.errors.js';
import { MessageGoneError } from './gmail.transport.js';
import type {
  GmailClient,
  GmailFullMessage,
  GmailMetadata,
  GmailStructure,
  ListPage,
  ListQuery,
  MessageRef,
} from './gmail.transport.js';
import type { GmailApiCredentials } from './inbox.config.js';

/**
 * The Gmail API adapter (MAIL_TRANSPORT=gmail_api, M11). READ-ONLY: the scope is gmail.readonly and the HTTP client can
 * only GET. The token reaches the whole mailbox, so the label rule is held here as the folder rule is over IMAP:
 *
 *  - a listing names one of the configured labels, and only one that was resolved;
 *  - a message is read only while it carries such a label, checked BEFORE a request that could return its body;
 *  - an envelope request names the fields it wants: Gmail's metadata format otherwise adds a snippet of the body;
 *  - attachments are listed and never downloaded.
 */

const LabelsResponse = z.object({
  labels: z.array(z.object({ id: z.string(), name: z.string() })).default([]),
});
const ProfileResponse = z.object({ historyId: z.string() });
const IdsResponse = z.object({
  messages: z.array(z.object({ id: z.string(), threadId: z.string() })).default([]),
  nextPageToken: z.string().optional(),
});
const Changed = z
  .array(z.object({ message: z.object({ id: z.string(), threadId: z.string() }) }))
  .default([]);
const HistoryResponse = z.object({
  history: z.array(z.object({ messagesAdded: Changed, labelsAdded: Changed })).default([]),
  historyId: z.string(),
  nextPageToken: z.string().optional(),
});

interface ApiPart {
  partId?: string | undefined;
  mimeType?: string | undefined;
  filename?: string | undefined;
  headers?: { name: string; value: string }[] | undefined;
  body?:
    | { size?: number | undefined; data?: string | undefined; attachmentId?: string | undefined }
    | undefined;
  parts?: ApiPart[] | undefined;
}
const PartResponse: z.ZodType<ApiPart> = z.lazy(() =>
  z.object({
    partId: z.string().optional(),
    mimeType: z.string().optional(),
    filename: z.string().optional(),
    headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
    body: z
      .object({
        size: z.number().optional(),
        data: z.string().optional(),
        attachmentId: z.string().optional(),
      })
      .optional(),
    parts: z.array(PartResponse).optional(),
  }),
);
const MessageResponse = z.object({
  id: z.string(),
  threadId: z.string(),
  labelIds: z.array(z.string()).default([]),
  internalDate: z.string().optional(),
  payload: PartResponse.optional(),
});
type ApiMessage = z.infer<typeof MessageResponse>;

/** The same 64-bit id: hex in the API, decimal over IMAP (X-GM-MSGID) and in every stored message. */
export const toDecimalId = (hex: string): string => BigInt(`0x${hex}`).toString();
export const toHexId = (decimal: string): string => BigInt(decimal).toString(16);
const byId = (a: MessageRef, b: MessageRef): number => {
  const d = BigInt(a.id) - BigInt(b.id);
  return d < 0n ? -1 : d > 0n ? 1 : 0;
};

const IDS = 'id,threadId,labelIds,internalDate';
const ENVELOPE_HEADERS = [
  'From',
  'To',
  'Cc',
  'Reply-To',
  'Subject',
  'Date',
  'Message-ID',
  'In-Reply-To',
  'Received',
] as const;
/** The part tree without any part's data. Field masks do not recurse, so the nesting is spelled out. */
const TREE = ((): string => {
  const one = 'partId,mimeType,filename,headers,body(size)';
  let mask = one;
  for (let depth = 0; depth < 8; depth++) mask = `${one},parts(${mask})`;
  return mask;
})();

const headerOf = (p: ApiPart | undefined, name: string): string | undefined => {
  const v = p?.headers?.find((h) => h.name.toLowerCase() === name)?.value;
  return v?.replace(/\r?\n[ \t]+/g, ' ').trim() || undefined;
};
/** Ordinary after a break, not a fault. */
const HISTORY_EXPIRED = 'Gmail no longer keeps its history as far back as the last poll (HTTP 404)';

type ReceivedFrom = 'google' | 'another Received header' | 'internalDate';
/** The warning for a received message whose time did not come from Google's own header; its fields: gmailId, used. */
export const RECEIVED_FALLBACK = 'received time NOT from the mx.google.com header';

/**
 * When Google received the message, which is what IMAP's INTERNALDATE gives: the date Google's own server
 * (mx.google.com) wrote in its Received header. Google adds one more header above that for an internal hand-over,
 * seconds later, so only the top two are looked at: anything lower came with the message and may be forged.
 * `internalDate` is documented as this time and is not: on real mail it equals the Date header, which the SENDER writes
 * (specs/M11). It is the last resort: right for your own sent mail, which has no Received header; for a received message
 * without Google's header it is reported (RECEIVED_FALLBACK), because the sender's clock is then trusted.
 */
const receivedAtOf = (m: ApiMessage): { at: Date | undefined; from: ReceivedFrom } => {
  const top = (m.payload?.headers ?? [])
    .filter((h) => h.name.toLowerCase() === 'received')
    .slice(0, 2)
    .map((h) => h.value);
  const google = top.find((v) => /\bby mx\.google\.com\b/.test(v));
  const stamp = (google ?? top[0])?.split(';').at(-1);
  const at = Date.parse(stamp?.replace(/\([^)]*\)/g, '').trim() ?? '');
  if (Number.isFinite(at))
    return { at: new Date(at), from: google ? 'google' : 'another Received header' };
  return {
    at: m.internalDate === undefined ? undefined : new Date(Number(m.internalDate)),
    from: 'internalDate',
  };
};
const addressesOf = (p: ApiPart | undefined, name: string) =>
  readAddressHeader(headerOf(p, name)).map((a) => ({
    ...a,
    ...(a.name ? { name: libmime.decodeWords(a.name) } : {}),
  }));

/** The declared charset, unless the bytes are already UTF-8: Google does not document which of the two it sends. */
function decodeText(data: string, part: ApiPart): string {
  const bytes = Buffer.from(data, 'base64url');
  const type = libmime.parseHeaderValue(headerOf(part, 'content-type') ?? '');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    try {
      text = new TextDecoder(type.params['charset'] ?? 'utf-8', { ignoreBOM: true }).decode(bytes);
    } catch {
      text = bytes.toString('utf8');
    }
  }
  // RFC 3676 soft line breaks, undone with the decoder the IMAP library uses.
  return type.params['format']?.toLowerCase().trim() === 'flowed'
    ? libmime.decodeFlowed(text, type.params['delsp']?.toLowerCase().trim() === 'yes')
    : text;
}

export class GmailApiClient implements GmailClient {
  readonly transport = 'gmail_api' as const;
  /** Label id -> name, for the whole mailbox; and the labels this client may read, by name. */
  private names = new Map<string, string>();
  private readonly opened = new Map<string, string>();

  constructor(
    private readonly http: GmailHttp,
    private readonly allowedLabels: readonly string[],
    private readonly secrets: readonly string[] = [],
    /** Counts and ids only: never a subject, an address or any text from a message. */
    private readonly warn?: (message: string, fields: Record<string, string>) => void,
  ) {}

  static fromCredentials(
    creds: GmailApiCredentials,
    allowedLabels: readonly string[],
    warn?: (message: string, fields: Record<string, string>) => void,
  ): GmailApiClient {
    return new GmailApiClient(
      new HttpGmail(creds),
      allowedLabels,
      [creds.clientSecret, creds.refreshToken, creds.clientId],
      warn,
    );
  }

  private async guard<T>(operation: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof MessageGoneError) throw err; // an id and a label name, nothing to scrub
      throw sanitizeTransportError(operation, err, this.secrets);
    }
  }

  async resolveLabelId(name: string): Promise<string | null> {
    return await this.guard('labels.list', async () => {
      if (!this.allowedLabels.some((l) => l.toLowerCase() === name.toLowerCase()))
        throw new Error(`"${name}" is not a configured label`);
      if (isForbiddenFolder(name)) throw new Error(`"${name}" is a system folder, not a label`);
      const { labels } = LabelsResponse.parse(await this.http.get('/labels'));
      this.names = new Map(labels.map((l) => [l.id, l.name]));
      const found = labels.find((l) => l.name.toLowerCase() === name.toLowerCase());
      if (!found) return null;
      this.opened.set(found.name, found.id);
      return found.name;
    });
  }

  private labelIdOf(folder: string): string {
    const id = this.opened.get(folder);
    if (id === undefined || isForbiddenFolder(folder))
      throw new Error(`refusing to read "${folder}": not one of the configured labels`);
    return id;
  }

  async listMessageRefs(query: ListQuery): Promise<ListPage> {
    return await this.guard('messages.list', async () => {
      const labelId = this.labelIdOf(query.labelId);
      const prior = query.cursor && 'historyId' in query.cursor ? query.cursor : undefined;
      if (prior && !prior.listing) {
        const page = await this.gainedSince(prior, labelId);
        if (page) return page;
      }
      const resync = prior && !prior.listing ? HISTORY_EXPIRED : prior?.listing?.resync;
      return await this.listing(query, labelId, prior?.listing ? prior : undefined, resync);
    });
  }

  /**
   * What the label gained since the history id. Null when Google no longer keeps that far back (404): expected after
   * a week or so without a poll, and answered with the WHOLE label, not mail since a date. A message received long
   * ago and labelled in the gap would not be in that; the whole label costs a few list calls and no body.
   */
  private async gainedSince(prior: HistoryFolderCursor, labelId: string): Promise<ListPage | null> {
    const changed = new Map<string, MessageRef>();
    let historyId: string;
    let pageToken: string | undefined;
    try {
      do {
        const r = HistoryResponse.parse(
          await this.http.get('/history', {
            startHistoryId: prior.historyId,
            labelId,
            historyTypes: ['messageAdded', 'labelAdded'],
            maxResults: '500',
            ...(pageToken ? { pageToken } : {}),
          }),
        );
        for (const h of r.history)
          for (const c of [...h.messagesAdded, ...h.labelsAdded])
            changed.set(c.message.id, refOf(c.message, prior.folder));
        ({ historyId, nextPageToken: pageToken } = r);
      } while (pageToken);
    } catch (err) {
      if (err instanceof GmailApiError && err.status === 404) return null;
      throw err;
    }
    // History says what happened, not what is so: a message may have been deleted or unlabelled since. That is found
    // out when it is read (MessageGoneError), one at a time: asking about all of them here would spend the quota of a
    // large batch before the first of it is stored.
    return {
      refs: [...changed.values()].sort(byId),
      cursor: { folder: prior.folder, historyId },
      hasMore: false,
    };
  }

  /**
   * The label's messages, ids only, oldest first. messages.list gives the newest first, so all ids are read and this
   * page cut from them. The history id is taken BEFORE the first page: what arrives meanwhile is the next poll's.
   */
  private async listing(
    query: ListQuery,
    labelId: string,
    unfinished: HistoryFolderCursor | undefined,
    resync: string | undefined,
  ): Promise<ListPage> {
    const historyId =
      unfinished?.historyId ?? ProfileResponse.parse(await this.http.get('/profile')).historyId;
    const since = unfinished ? unfinished.listing?.since : query.since;
    const afterId = BigInt(unfinished?.listing?.afterId ?? 0);
    const all: MessageRef[] = [];
    let pageToken: string | undefined;
    do {
      const r = IdsResponse.parse(
        await this.http.get('/messages', {
          labelIds: labelId,
          maxResults: '500',
          // Seconds, not a date: Gmail reads a date as midnight in California.
          ...(since ? { q: `after:${String(Date.parse(since) / 1000)}` } : {}),
          ...(pageToken ? { pageToken } : {}),
        }),
      );
      for (const m of r.messages) all.push(refOf(m, query.labelId));
      pageToken = r.nextPageToken;
    } while (pageToken);
    const rest = all.filter((r) => BigInt(r.id) > afterId).sort(byId);
    const refs = rest.slice(0, query.limit);
    const last = refs.at(-1);
    const hasMore = rest.length > refs.length;
    return {
      refs,
      cursor: {
        folder: query.labelId,
        historyId,
        ...(hasMore && last
          ? {
              listing: {
                afterId: last.id,
                ...(since ? { since } : {}),
                ...(resync ? { resync } : {}),
              },
            }
          : {}),
      },
      ...(resync ? { reset: resync } : {}),
      hasMore,
    };
  }

  /** Ids and labels, nothing else; undefined when the message no longer exists. */
  private async idsOf(hex: string): Promise<ApiMessage | undefined> {
    try {
      return MessageResponse.parse(
        await this.http.get(`/messages/${hex}`, { format: 'minimal', fields: IDS }),
      );
    } catch (err) {
      if (err instanceof GmailApiError && err.status === 404) return undefined;
      throw err;
    }
  }

  /** Reads one message, but only while it carries the label it was listed under. */
  private async read(ref: MessageRef, query: Record<string, string | readonly string[]>) {
    const labelId = this.labelIdOf(ref.folder);
    const hex = toHexId(ref.id);
    const now = await this.idsOf(hex);
    if (!now || !inLabel(now, labelId)) throw new MessageGoneError(ref);
    return MessageResponse.parse(await this.http.get(`/messages/${hex}`, query));
  }

  async getMetadata(ref: MessageRef): Promise<GmailMetadata> {
    return await this.guard('messages.get (metadata)', async () =>
      toMetadata(
        this.toRaw(
          await this.read(ref, {
            format: 'metadata',
            metadataHeaders: ENVELOPE_HEADERS,
            fields: `${IDS},payload(headers)`,
          }),
        ),
      ),
    );
  }

  async getFull(ref: MessageRef): Promise<GmailFullMessage> {
    return await this.guard('messages.get (full)', async () => {
      const m = await this.read(ref, { format: 'full', fields: `${IDS},payload` });
      const parts = new Map<string, ApiPart>();
      return await toFullMessage(
        this.toRaw(m, parts),
        async (p) => {
          const part = parts.get(p.part ?? '');
          if (!part) return '';
          let data = part.body?.data;
          // A long text part comes by reference. Only text parts are ever asked for here.
          if (data === undefined && part.body?.attachmentId !== undefined) {
            const r = await this.http.get(
              `/messages/${m.id}/attachments/${part.body.attachmentId}`,
            );
            data = z.object({ data: z.string() }).parse(r).data;
          }
          return data === undefined ? '' : decodeText(data, part);
        },
        () =>
          this.warn?.('message has no usable body part: stored with an empty body', {
            gmailId: ref.id,
          }),
      );
    });
  }

  async getStructure(ref: MessageRef): Promise<GmailStructure> {
    return await this.guard('messages.get (structure)', async () =>
      toStructure(
        this.toRaw(await this.read(ref, { format: 'full', fields: `${IDS},payload(${TREE})` })),
      ),
    );
  }

  private toRaw(m: ApiMessage, parts = new Map<string, ApiPart>()): RawMessage {
    const top = m.payload;
    const partOf = (p: ApiPart, path: string): RawPart => {
      parts.set(path, p);
      return {
        type: p.mimeType,
        part: path,
        size: p.body?.size,
        disposition: libmime.parseHeaderValue(headerOf(p, 'content-disposition') ?? '').value,
        filename: p.filename ? libmime.decodeWords(p.filename) : undefined,
        children: p.parts?.map((c, i) => partOf(c, `${path}.${String(i)}`)),
      };
    };
    const subject = headerOf(top, 'subject');
    const received = receivedAtOf(m);
    const ownMail = m.labelIds.some((l) => l === 'SENT' || l === 'DRAFT');
    if (received.from !== 'google' && !ownMail)
      this.warn?.(RECEIVED_FALLBACK, { gmailId: toDecimalId(m.id), used: received.from });
    return {
      id: toDecimalId(m.id),
      threadId: toDecimalId(m.threadId),
      labels: m.labelIds.map((id) => this.names.get(id) ?? id),
      receivedAt: received.at,
      headers: {
        from: addressesOf(top, 'from'),
        to: addressesOf(top, 'to'),
        cc: addressesOf(top, 'cc'),
        replyTo: addressesOf(top, 'reply-to'),
        subject: subject && libmime.decodeWords(subject),
        date: headerOf(top, 'date'),
        messageId: headerOf(top, 'message-id'),
        inReplyTo: headerOf(top, 'in-reply-to'),
        references: headerOf(top, 'references'),
        listUnsubscribe: headerOf(top, 'list-unsubscribe'),
      },
      root: top && partOf(top, '0'),
    };
  }

  /** Nothing is held open. */
  close(): Promise<void> {
    return Promise.resolve();
  }
}

const refOf = (m: { id: string; threadId: string }, folder: string): MessageRef => ({
  id: toDecimalId(m.id),
  threadId: toDecimalId(m.threadId),
  folder,
});

/** In the label now. Trash and spam keep their labels in the API; over IMAP they leave the folder. */
const inLabel = (m: ApiMessage, labelId: string): boolean =>
  m.labelIds.includes(labelId) && !m.labelIds.includes('TRASH') && !m.labelIds.includes('SPAM');
