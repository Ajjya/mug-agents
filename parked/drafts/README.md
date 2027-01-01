# Gmail drafts (M4b): parked

**Off since 30 December 2026.** The mailbox is read-only: `npm run drafts` refuses, and nothing in `src/` or `scripts/`
imports this folder. The code is type-checked, linted and tested as before (`test/unit/drafts-*.test.ts`).

**30 December 2026: the code is kept, the route is closed.** It is off for now, not for good, but it is not a switch. The
Gmail token's scope is `gmail.readonly`; writing through the API again takes a new authorisation with a wider scope, a new
consent screen and a new token. Reopening it is a deliberate act with that cost:

1. a credential that can write. This code appends over IMAP, so as it stands it needs `IMAP_USER` and an
   `IMAP_APP_PASSWORD`, which can write to the whole mailbox. Over the Gmail API it needs the new authorisation above, and
   a new writer in place of `drafts-imap.ts`;
2. `draft_external_message` back to `auto` in `src/approvals/autonomy.ts`;
3. this folder back to `src/drafts/`, `cli.ts` back to `scripts/drafts.ts`, and their imports;
4. an exception in `test/unit/inbox-imap-access.test.ts`, which allows no mailbox write today, and the two others that
   lost theirs (`inbox-raw-body.test.ts`, `mail-transports.test.ts`).

**1 January 2027: its only source of new messages is gone.** The Speakers agent, which wrote every message this code put
in Gmail, was removed (docs/agents.md, "Speakers agent"). So this is **two steps from working, not one**: the credential
and the route above, and something that writes messages: the agent restored from git history and reconnected to the
approvals and the inbox, or whatever replaces it. Until then a push has only the messages stored before the removal.

What follows is how it worked when it was on.

The Speakers agent's drafts, put into **your Gmail as drafts**, threaded where a thread exists. You open them in Gmail,
read them and send them yourself. This replaces copying text out of `speakers -- show`, and does nothing else.

**Nothing in this milestone can send.** The one write to the mailbox is an IMAP `APPEND` to `[Gmail]/Drafts`, made by a
dedicated client that has no method to select, store, expunge or delete (and whose session type has none either).
Under it, every command the IMAP library issues passes an allow-list: `SELECT`, `STORE`, `EXPUNGE`, `COPY`, `MOVE`,
`DELETE` never reach the socket. `INBOX` and `[Gmail]/All Mail` are never opened or named. Nothing in Gmail is ever
deleted or replaced: a superseded draft stays, `drafts status` tells you, and you delete it yourself. No model is
called: the draft is the stored subject and body, verbatim. `send_external_message` stays `approve`, with no
implementation.

```bash
npm run drafts -- pending                       # eligible, not yet in Gmail; then the NOT eligible ones, and why
npm run drafts -- show <messageId>              # the exact MIME a push would append
npm run drafts -- push [--limit n] [--write]    # a dry run (prints the MIME) unless --write
npm run drafts -- status                        # pushed messages against Gmail Drafts: current, superseded, missing
```

**What is eligible.** All of: status `draft` or `approved` (a Gmail draft is not a send); drafted for email **and**
the speaker's delivery is `email` today (M3b's `chooseDelivery`); the address is not on a reserved test domain
(`.invalid`, `.test`, `.example`, `example.com`: seed data); never pushed before. A `manual:linkedin`,
`manual:whatsapp` or `no_contact` message is never appended and is not an error: it already has a task telling you to
send it by hand, and `pending` lists it with the reason, so a speaker with no address is visible, not silently absent.

Today that is **zero messages**: your speakers reach you on LinkedIn and have no stored address, and the only
speakers with one are the sample seed (`@speakers.invalid`). The foundation is built for when addresses arrive.

**Threading.** A draft answers the latest inbound message linked to the same speaker and event that arrived before
it was written (a thank-you answers nothing). Then: `In-Reply-To` that message's `Message-ID`, `References` its
chain plus its `Message-ID`, `Re: <subject>` (never `Re: Re:`), to its `Reply-To` when present, else its `From`, and
the original quoted underneath (`On <date>, <name> wrote:`, in `EVENT_TIME_ZONE`). Otherwise it is a message of our
own: no `In-Reply-To`, no `References`, the subject as written, to the speaker's address. `From` is `IMAP_USER`
(named `DRAFTS_FROM_NAME` if set). Gmail threads on References and the subject; `X-GM-THRID` cannot be set on append.

**The recipient is checked, wherever it came from.** A `Reply-To` or `From` is written by whoever sent that inbound
message, so it is not trusted for being there. Every recipient must be off the reserved test domains AND either one of
the linked speaker's own addresses or on the `contacts` allow-list. One that fails gets no draft: `pending` lists it as
not eligible, and `push --write` leaves an open task naming the message and the refused address (one per message and
address). To allow the address, put it on the list (`npm run inbox -- set-role <address> <role>`) or on the speaker.

**MIME.** UTF-8 end to end: non-ASCII headers as RFC 2047 encoded-words, the body quoted-printable, never raw
8-bit. Portuguese and Ukrainian round-trip byte-identical (tested).

**Once, and only once.** Before the `APPEND`, a push claims the message by writing its generated `Message-ID`
(`<mug-agents.m4b.<id>@<your domain>>`) with the version it read: of two concurrent pushes exactly one claims it,
and a unique index means no `Message-ID` is ever held by two messages. After the server confirms, the UID
`APPENDUID` returned is stored with `appendedAt`. A confirmed message is never appended again, **even if you delete
its draft**: `status` reports it missing instead. A claim whose `APPEND` failed or never confirmed is left alone for
10 minutes (another push may be running), then looked up in Drafts by its `Message-ID`: found, it is recorded;
not found, it is appended under the same `Message-ID`. The 10 minutes outlive any `APPEND`: one that has not answered
in 2 minutes has its connection closed, so it cannot land after another push has looked. A claim that hits the
unique index (another message already holds that `Message-ID`) is reported as that, never as a lost race.

`status` opens `[Gmail]/Drafts` **read-only** (`EXAMINE`) and searches it; it fetches no message.

## Manual verification (run once against your real mailbox)

`pending` lists nothing eligible today. To run this, give one speaker in a test event an address you own (not a
reserved domain) and have a draft stored for them (no command writes one since 1 January 2027), then:

1. `npm run drafts -- pending`: what is waiting, and what is not eligible and why.
2. `npm run drafts -- show <id>`: read the MIME (headers, encoded subject, quoted-printable body).
3. `npm run drafts -- push --limit 1 --write`.
4. Open Gmail Drafts: the right thread (for a reply), the right recipient, dates and times matching the event.
5. `npm run drafts -- push --limit 1 --write` again: nothing new appears, and it says so.
6. Delete that draft in Gmail yourself; `npm run drafts -- status` reports it **missing**, and a further push does not
   re-append it.
