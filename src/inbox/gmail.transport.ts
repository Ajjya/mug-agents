import type { FolderCursor } from '../domain/inbox.schema.js';
import type { MailTransportName } from '../domain/mail-transport.js';

/**
 * The mail transport: one contract, two adapters chosen by MAIL_TRANSPORT (M11): imap.client.ts and
 * gmail-api.client.ts. An adapter fetches; what a message means is decided in canonical.ts. Two interfaces, and the difference between them is the
 * access-control model:
 *
 *  - {@link GmailMetadataClient} can list a label's folder, read ENVELOPES (headers) and nothing more. It
 *    has **no method that returns a body**. Everything the candidate path touches is typed as this, so a
 *    body is unreachable for a candidate, not merely unused.
 *  - {@link GmailClient} adds `getFull`, and only the admitted path holds one.
 *
 * The scoping unit is the FOLDER, which is a label: Gmail's IMAP exposes every label as a folder, opened only
 * read-only (EXAMINE). `listMessageRefs` REQUIRES one: there is no way to express a listing of the whole
 * mailbox, and both adapters refuse any label they were not configured with.
 * No call in this repository writes (APPEND, STORE, EXPUNGE, COPY, ...: source-scanned).
 *
 * Tests use a fake implementation fed from committed fixture JSON; nothing here touches the network.
 */

export interface MessageRef {
  /** Gmail's id for the message, in DECIMAL (X-GM-MSGID), whichever transport: the dedup key. */
  id: string;
  /** Gmail's thread id, in decimal (X-GM-THRID). */
  threadId: string;
  /** The folder (label) the listing came from. */
  folder: string;
  /** The IMAP adapter's own handle: the UID the message has in that folder. Nothing outside it reads this. */
  uid?: number;
}

export interface GmailHeaders {
  from?: string;
  to?: string;
  subject?: string;
  date?: string;
  /** The RFC `Message-ID` header (M4b replies into it). */
  messageId?: string;
  /** `In-Reply-To` and `References`: the chain a correct reply must extend (M4b). */
  inReplyTo?: string;
  /** Not part of ENVELOPE: only the admitted path (which reads headers with the body) has it. */
  references?: string;
  /** Where a reply should go when it is not the sender, and who else was copied. */
  replyTo?: string;
  cc?: string;
  /** `List-Unsubscribe`, verbatim (bounded). Its presence marks a mailing-list message. */
  listUnsubscribe?: string;
}

/** Headers, labels and the received time. No body, no snippet: there is nowhere to put one. */
export interface GmailMetadata {
  id: string;
  threadId: string;
  /**
   * Label NAMES, the folder it was read from included. Our own labels, `SENT` and `DRAFT` are spelled the same by
   * both transports; other system labels are as the transport gives them (`\Inbox`, `INBOX`): see specs/M11.
   */
  labelIds: string[];
  /** ISO-8601: when Google received it. Not when it was labelled, and never the sender's Date header. */
  receivedAt: string;
  headers: GmailHeaders;
}

export interface GmailAttachmentInfo {
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

/** What only the admitted path can read. Attachments are listed (name, type, size), never downloaded. */
export interface GmailFullMessage extends GmailMetadata {
  bodyText: string;
  attachments: GmailAttachmentInfo[];
  /** A `text/calendar` / `application/ics` MIME part exists. */
  hasCalendarPart: boolean;
}

/** The two structural facts the deterministic rules use. No body, no text part. */
export interface GmailStructure {
  id: string;
  listUnsubscribe?: string;
  hasCalendarPart: boolean;
}

export interface ListQuery {
  /** Required: the folder (label) the listing is scoped to, as LIST reports it. */
  labelId: string;
  /** Where this adapter stopped, as its last page said. Absent: from the start of the folder. */
  cursor?: FolderCursor | undefined;
  /** Narrows by received date (`YYYY-MM-DD`); the folder scopes. */
  since?: string;
  /** At most this many refs, oldest first (what an API history read returns is not paged). */
  limit: number;
}

export interface ListPage {
  /** Oldest first. */
  refs: MessageRef[];
  /** Pass it back for the next page, or store it for the next poll. Opaque to everything but the adapter. */
  cursor: FolderCursor;
  /** Why, in words, when the cursor given no longer meant anything: this page is of a listing from the start. */
  reset?: string;
  /** More refs exist after the last one returned. */
  hasMore: boolean;
}

/** A listed message no longer exists, or no longer carries its label: nothing to read, and no reason to stop. */
export class MessageGoneError extends Error {
  constructor(ref: MessageRef) {
    super(`message ${ref.id} is gone from "${ref.folder}"`);
    this.name = 'MessageGoneError';
  }
}

export interface GmailMetadataClient {
  /** Whose cursor this is. For storing the cursor and for nothing else. */
  readonly transport: MailTransportName;
  /** Resolves a label NAME to its folder path via LIST. Null when there is no such folder (never "everything"). */
  resolveLabelId(name: string): Promise<string | null>;
  listMessageRefs(query: ListQuery): Promise<ListPage>;
  /** ENVELOPE only. */
  getMetadata(ref: MessageRef): Promise<GmailMetadata>;
}

export interface GmailClient extends GmailMetadataClient {
  getFull(ref: MessageRef): Promise<GmailFullMessage>;
  /** Headers and BODYSTRUCTURE only (no part downloaded): for backfilling messages stored before the rules. */
  getStructure(ref: MessageRef): Promise<GmailStructure>;
  /** Ends the session. Safe to call when nothing was ever connected. */
  close(): Promise<void>;
}
