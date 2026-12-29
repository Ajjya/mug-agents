# M4b: the Speakers agent's drafts, as Gmail drafts

Transport only. A `messages` document the Speakers agent wrote becomes a draft in `[Gmail]/Drafts`, threaded where a
thread exists. You review and send it from Gmail. No model is called, nothing can send, and nothing in Gmail is deleted
or replaced.

## The count (spec 3), reported before coding

**Zero.** No draft the speakers pipeline would produce today goes to a speaker with an email address:

- The real event (_Vector search in production_, 2027-02-19) has 3 speakers in its pipeline. All are `idea`, so the
  agent drafts nothing for them (the first message is yours). All 3 are LinkedIn-only.
- Of 23 speakers, 4 have an address, all sample-seed speakers on `@speakers.invalid`.
- The dev database holds 6 `draft`/`approved` messages with `channel: email`. All are smoke-test leftovers from
  17 November, addressed to those seed speakers, and 2 of them are `invitation` drafts, a kind the agent no longer
  writes. They are **not eligible** (reserved test domain), and `drafts pending` lists each one with that reason.

So this is a correct foundation that is quiet today. `npm run drafts -- pending` against the dev database shows
0 eligible and those 6 not eligible.

## IMAP library and the exact APPEND call

`imapflow` **2.12.1** (installed; read from its shipped `dist/esm/commands/append.js` and `imap-flow.d.ts`, not
written from memory):

```ts
// src/drafts/drafts-imap.ts, ImapDraftsWriter.appendDraft
const res = await s.append(DRAFTS_FOLDER, raw, ['\\Draft'], new Date());
// DRAFTS_FOLDER = '[Gmail]/Drafts'
// res: { destination, uid?, uidValidity?: bigint, seq? } | false
```

`uid`/`uidValidity` come from the `APPENDUID` response code (UIDPLUS). `seq` is set only when the destination is the
selected mailbox, and this client never selects one. Before its first APPEND the writer checks with LIST that
`[Gmail]/Drafts` exists and is flagged `\Drafts`. If not, it refuses.

## How the safety rules are enforced

| Rule                                   | Enforced by                                                                                                                                                                                                                                                                |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only write is APPEND to Drafts         | Source scan: exactly one `.append(` call in `src/`+`scripts/`, in `drafts-imap.ts`, with `DRAFTS_FOLDER` as its folder. The scan still forbids every other write verb and method everywhere.                                                                               |
| No SELECT / STORE / EXPUNGE, ever      | `restrictCommands` wraps imapflow's internal `exec`, which every command goes through. A verb outside the client's allow-list is rejected before a tag reaches the socket. Tested against the **real** imapflow and a fake IMAP server on localhost that records the wire. |
| Dedicated write client                 | `DraftsWriter` has only `appendDraft` and `close`. Its session type `AppendSession` has only `connect`, `list`, `append`, `logout`. Type-level test (`expectTypeOf<keyof ...>`).                                                                                           |
| INBOX / All Mail never opened or named | Source scan (the only `[Gmail]` literal in `src/`+`scripts/` is `'[Gmail]/Drafts'`, once) plus wire and fake-session tests.                                                                                                                                                |
| No double append, even under a race    | A claim before the APPEND (see below), the unique index, and `appendedAt` meaning never again.                                                                                                                                                                             |
| App password in no log line            | Real imapflow + a fake server that refuses LOGIN and echoes the credentials. The error, the push report, and `AppLogger` output at `trace`/`debug`/`error` are checked for the password, its compact form and the AUTH PLAIN payload.                                      |

## Decisions not dictated by the spec (please check)

1. **Which inbound message a draft replies to.** Nothing in `messages` referenced an inbound message before. At
   push time, the target is the latest inbound message linked to the same speaker **and** event that arrived before
   the draft was written and has a `Message-ID`. It is stored as `inReplyToMessageId` when the message is claimed. A
   `thank_you` never replies (spec 6: "a thank-you answers nothing"). A first chase finds nothing linked and is
   standalone by itself. Today none of the 467 inbound messages is linked to a speaker, so the reply case is quiet too.
2. **Eligibility is stricter than the spec in two ways.** The draft must have been written for `email` **and**
   `chooseDelivery` must say `email` today. A LinkedIn draft whose speaker later gained an address already has a
   "send by hand" task, and appending it as well would invite a double send. Also, addresses on reserved test
   domains are not eligible. Without that rule, the 6 smoke-test drafts would have been the first real pushes.
3. **Two fields beyond spec 8.** `appendClaimedAt` marks the claim, and `gmailDraftUidValidity` is stored because a UID
   means nothing without its UIDVALIDITY.
4. **The race is decided by the version check, not the unique index alone.** Two pushes of the **same** message
   write the same `Message-ID` to the same document, and a unique index cannot see that. The claim is written with
   the version the push read, so exactly one succeeds and the other appends nothing (`lost_race`). The unique
   index guarantees no `Message-ID` is ever held by **two** messages. Both are tested against real MongoDB (the shared
   repository contract) and the in-memory fake.
5. **A claim that never confirmed** (APPEND failed, or a crash) stays blocked for 10 minutes (five times the 2-minute
   APPEND deadline, past which the connection is closed so the APPEND cannot complete later), then is looked up in
   Drafts by its `Message-ID`. If found, it is recorded. If not, it is appended under the **same** `Message-ID`. A
   **confirmed** one is never re-appended, even after you delete its draft.
6. **`status` opens `[Gmail]/Drafts` read-only (EXAMINE)** and runs UID/HEADER SEARCH. That is the one folder open
   added by this milestone. It is never read-write, and it is never INBOX or All Mail.
7. **The raw-body boundary from M4a is widened by one caller.** The reply quote needs the original text, so
   `src/drafts/drafts.service.ts` calls `getRawBody` exactly once (scan-enforced). The quote goes only into your Drafts
   folder. No model is called anywhere in `src/drafts/` (scan-enforced).
8. **The `contacts` allow-list is enforced on every recipient** (review follow-up). A reply's `To` comes from the
   inbound `Reply-To` or `From`, which its sender chose; it must be one of the speaker's own addresses or on
   `contacts`, and never a reserved domain. A refused recipient gets no draft and an open task naming the message
   and the address.

## Found on real data

The reply-threading test runs over real stored headers. `npm run drafts -- export-reply-sources` writes headers only,
no body, to `private/drafts/reply-sources.json`, which is git-ignored. It caught a bug the fictional fixture didn't:
a real subject with a double space lost one space in the ASCII folding path. Subjects whose whitespace is not single
spaces are now encoded, which keeps them exact. Committed fixtures stay fictional (docs/data-handling.md), and the
real-headers suite is skipped when the private file is absent.

## Not verified here

- A real push into Gmail, and threading as Gmail displays it. That is the README checklist, and it needs one speaker
  with an address you own.
- Whether Gmail answers `UID SEARCH HEADER Message-ID` as `status` expects. The reader is tested against a fake
  session, not the real library on the wire.

## What changes when sending is added

The coupling sits in four places. (1) **The MIME builder is reusable as is.** A send over SMTP would build the same
bytes, so what you reviewed in Gmail is what goes out. (2) **The `messages` lifecycle.** Today `sent` is set only by a
human (`speakers sent`), and chases are measured from that. A system send must set `sentAt`/`sentBy` itself,
idempotently, on its own claim field. It cannot reuse `rfcMessageIdGenerated`/`appendedAt`, which mean "a draft
exists", not "it went out". (3) **The draft left behind.** This system never deletes from Gmail, so a message
sent by the system would leave its Gmail draft in place. Either sending deletes the draft, which breaks the
never-delete rule and needs a write client with `STORE`/`EXPUNGE` on Drafts, or sending happens only by you from
Gmail and the system just detects it. In that case `status` "missing" becomes "probably sent", and needs the Sent
folder to confirm, which is another `[Gmail]/...` folder to open. (4) **Autonomy and transport.**
`send_external_message: approve` needs an ApprovalRequest flow per send. It also needs an SMTP client, a new
credential surface with the same scrubbing, and a separate client, as this one is. `approved` already means "send
this now", so the queue exists. Nothing in the draft content or eligibility would change.

## Commands

```bash
npm run drafts -- pending
npm run drafts -- show <messageId>
npm run drafts -- push [--limit n] [--write]
npm run drafts -- status
npm run drafts -- export-reply-sources
```

`npm run verify` is clean: 89 test files, 1422 tests.
