# M4b — Gmail drafts (spec for Claude Code)

**Status: off since 30 December 2026.** The mailbox is read-only; the code is kept in `parked/drafts/`.
Since 1 January 2027 nothing writes the messages it would push: the Speakers agent was removed (docs/agents.md).

Project: **mug-agents**. Milestone: **M4b**.
Depends on M0–M4a merged, including the triage work of 1–5 December.

**This spec replaces the earlier M4b.** The earlier one also drafted replies to
inbound questions from an event-record fact table. The archive says no: 133 of 134
distinct `asks` in my mail are not questions a record could answer, they are things
I am asked to do. That idea is dropped; it is not deferred, it was wrong.

M4b is now **transport only**.

---

## 1. Goal

Take the drafts the Speakers agent already writes into `messages` and put them in my
Gmail as real drafts, correctly threaded where a thread exists. I review and send
them myself.

Today I copy those out of `speakers -- show` by hand. This milestone removes that
step and nothing else.

## 2. Out of scope

Sending, in any form, and no groundwork for it. Writing new drafts of any kind —
the content already exists, this milestone moves it. Replies to inbound mail.
Attachments. Any Gmail write other than `APPEND` to the drafts folder. Deleting or
replacing anything in Gmail. The supervisor and Telegram (M6).

## 3. Honest scope, to be reported before coding

The Speakers agent routes most of my speakers to `manual:linkedin`, because my
speakers reach me on LinkedIn and have no stored email address. Only the
`delivery === 'email'` ones can become Gmail drafts.

**Report, before writing code:** how many drafts the speakers pipeline would
currently produce for speakers that have an email address. If the answer is two,
say two. I would rather build a correct foundation knowing it is quiet today than
discover the number after the work.

## 4. Design rules

1. **The only write to Gmail is `APPEND` to `[Gmail]/Drafts`** (confirmed present,
   with `UIDPLUS`). No mailbox is ever opened read-write. `INBOX` and
   `[Gmail]/All Mail` are still never opened at all. `APPEND` needs no `SELECT` —
   keep it that way and assert it: no `SELECT`, no `STORE`, no `EXPUNGE`, ever.
2. **A dedicated write client.** The object used for `APPEND` is a separate,
   minimal client with no method for `SELECT`, `STORE`, `EXPUNGE` or `DELETE` at
   all — not the existing client behind a flag. A capability an object does not
   have cannot be called by mistake, and the type system should say so.
3. **Nothing in Gmail is deleted or replaced.** A superseded draft stays; the
   database records which one is current and the CLI says so. I will delete a stale
   draft myself.
4. **Idempotent by natural key.** A `messages` document is appended at most once.
   Store the `Message-ID` we generate and the UID `APPENDUID` returns. A second run
   appends nothing and says so. A unique index on the generated `Message-ID` makes
   a double append impossible even under a race.
5. **The draft is the message as the Speakers agent wrote it.** No model is called
   in this milestone. If a draft's text is wrong, that is an M3b bug and is fixed
   there.
6. Autonomy: `draft_external_message -> auto`. `send_external_message` stays
   `approve` and has no implementation.
7. Version rule: read the installed IMAP library's `APPEND` API against its current
   docs. Do not write it from memory.

## 5. Which drafts get appended

A `messages` document is eligible when all hold:

- `status` is `draft` or `approved` — a Gmail draft is not a send, and Gmail is a
  better review surface than a CLI
- its delivery is `email` (from M3b's `chooseDelivery`), so a recipient address
  exists
- it has not been appended before

A `manual:linkedin`, `manual:whatsapp` or `no_contact` message is never appended
and is not an error: it already has a task telling me to send it myself.

## 6. Threading

Two cases, and the code must handle both.

**Replying to something we hold.** When the `messages` document references an
inbound message, use that message's stored `rfcMessageId`:

- `In-Reply-To:` the original's `rfcMessageId`
- `References:` the original's `References` plus its `Message-ID`
- `Subject:` `Re: <original subject>`, without doubling an existing `Re:`
- `To:` the original's `Reply-To` when present, otherwise its `From` — and only if that address passes the
  same checks as any recipient: not a reserved domain, and one of the speaker's own addresses or on the
  `contacts` allow-list. Otherwise no draft, and a task naming the message and the refused address.

**A message of our own.** A first chase or a thank-you answers nothing. No
`In-Reply-To`, no `References`, the subject as the Speakers agent wrote it, `To:`
the speaker's address.

`From:` is my own address in both cases, with a generated `Message-ID` and a `Date`.

Gmail threads on `References` and subject. Do not try to set `X-GM-THRID`; it
cannot be set on append.

Build the reply-case test from a real stored message's headers, not a fixture you
invent.

## 7. The MIME we produce

UTF-8 end to end. Non-ASCII headers encoded per RFC 2047, body quoted-printable or
base64 — never raw 8-bit.

My mail carries Portuguese and Ukrainian. A test must round-trip both: a subject and
a body containing `Olá, até já` and `З повагою, Владислава Приходько` come back
byte-identical after encoding and decoding.

In the reply case, include the original beneath as a quoted block with the usual
`On <date>, <name> wrote:` line. I review in Gmail and want the context under my
eyes; the recipient expects it too.

## 8. Storage

Extend `messages` (same Input / Doc / Patch pattern, `.strict()`, codecs at the
boundary):

- `rfcMessageIdGenerated` — the `Message-ID` we put in the appended mail; unique
  index
- `gmailDraftUid` — what `APPENDUID` returned
- `appendedAt`
- `inReplyToMessageId?` — the inbound message this answers, when there is one

## 9. CLI

```
npm run drafts -- pending                     # eligible, not yet in Gmail
npm run drafts -- show <id>                   # the exact MIME we would append
npm run drafts -- push [--limit n] [--write]  # dry run unless --write
npm run drafts -- status                      # DB against Gmail: appended, superseded, missing
```

Dry run is the default for `push`, as with `repair-bodies`. `pending` also prints
the messages that are _not_ eligible and why — a speaker with no email address
should be visible here, not silently absent.

## 10. Tests

- **Fake IMAP client:** append called exactly once per message; a second run calls
  it zero times; the folder argument is `[Gmail]/Drafts` and nothing else.
- **No read-write access:** `SELECT`, `STORE` and `EXPUNGE` are never issued, and
  `INBOX` and All Mail are never named in any command. The write client has no such
  methods to call.
- **Threading, reply case:** headers built from a real stored message, including
  the no-double-`Re:` case.
- **Threading, standalone case:** no `In-Reply-To`, no `References`.
- **Encoding:** the Portuguese and Ukrainian round-trip above.
- **Eligibility:** a `manual:linkedin` message is never appended and produces no
  error.
- **Idempotency under a race:** two concurrent pushes of the same message append
  once; the unique index does the work.
- No test talks to a real Gmail account.

## 11. Credential hygiene, verified not assumed

Confirm `.env` is git-ignored and has never been committed — check the history, not
only the working tree. Assert in a test that the IMAP app password never reaches a
log line, including at debug level and inside error objects thrown by the IMAP
library.

## 12. Acceptance criteria

- [ ] `npm run verify` clean
- [ ] `drafts push --dry-run` prints valid, parseable MIME
- [ ] A real push creates exactly one Gmail draft; in the reply case it sits in the
      original thread
- [ ] A second push creates nothing and says so
- [ ] A `manual:*` message is never appended
- [ ] No mailbox is opened read-write; `INBOX` and All Mail are never opened
- [ ] The app password appears in no log output
- [ ] README: the draft workflow, the eligibility rules, and the plain statement
      that nothing in this milestone can send

## 13. Manual verification, for me

A numbered checklist in the README; I will run it once against my real mailbox:

1. `drafts pending` — what is waiting, and what is not eligible and why
2. `drafts show <id>` — read the MIME
3. `drafts push --limit 1 --write`
4. open Gmail: right thread, right recipient, dates and times matching the event
5. `drafts push --limit 1 --write` again — nothing new appears
6. delete that draft in Gmail myself; `drafts status` reports it missing rather
   than silently re-appending it

## 14. Deliverable

Branch or main, small commits. PR description: the IMAP library and version with the
exact `APPEND` call used; the §3 count; and one paragraph on what would have to
change when sending is added — I want to know the coupling before I build it.
