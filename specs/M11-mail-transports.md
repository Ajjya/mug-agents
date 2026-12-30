# M11: two mail transports, one interface (scoped, built and compared on real mail 28 Dec)

**What.** `MAIL_TRANSPORT=imap | gmail_api` in `.env` picks how mail is fetched. The default is `gmail_api` since 30 Dec
(it was `imap`, which is what ran before). Switching is a restart: nothing in the database moves, and switching back is the same line again.

**One interface, two adapters.** `src/inbox/gmail.transport.ts` is the interface. `imap.client.ts` and
`gmail-api.client.ts` implement it. An adapter lists, fetches, and undoes its protocol's encodings. It then hands a raw
message to `canonical.ts`, the one place that decides what a message is: which text part is the body, HTML to text,
what counts as an attachment, whether there is a calendar part, the size cap. Everything after that (quoted-history
split, normalisation, redaction, triage, tasks, event linking) gets the canonical message and is not told which
transport delivered it.

## Ids

Gmail's IMAP extension gives a message id in decimal; the API gives the same 64-bit number in hex
([Google's documentation](https://developers.google.com/workspace/gmail/imap/imap-extensions) says so). The canonical
id is the **decimal** one, because all 492 stored messages have it. The API adapter converts, message and thread ids
both. This is what makes the dedup key hold across a switch: without it every message in the label would look new.

## Cursors belong to the adapter

| Transport   | Its cursor                                          | Its document in `inbox_cursor`                         |
| ----------- | --------------------------------------------------- | ------------------------------------------------------ |
| `imap`      | the last UID per label folder, with its UIDVALIDITY | `key: "gmail"`, the one that already exists, unchanged |
| `gmail_api` | a `historyId`                                       | `key: "gmail_api"`, created by its first poll          |

The service stores the cursor its adapter returns and hands it back; it does not read inside it. Neither adapter sees
the other's. Switching back to a transport resumes from where that transport stopped, so it lists everything labelled
in between, and the message id absorbs what the other one stored.

## The first run after a switch

The new adapter has no cursor. It does **not** read the whole label:

1. The service takes the newest stored message's date, minus one day, and asks the adapter for the label's mail since
   then. The day is there because IMAP's `SINCE` compares calendar days in the server's own time zone.
2. The adapter's cursor is set to the mailbox's position **before** that listing (`UIDNEXT`, or the profile's
   `historyId`), so nothing that arrives during the run is skipped.
3. From the second run on, it is an ordinary poll.

That start is written to the cursor document (`seededFrom`) before anything is stored. A first run that fails starts
there again; worked out afresh it would start at the newest message the failed run had stored, and skip the rest.

**A stored message dated in the future is not counted** when the newest is looked for; the newest of the rest is. The
seed is the one position taken from `receivedAt`, and starting at a wrong future date would skip all mail before it.
Capping that date at today would skip the same mail. The running cursors are not derived from any date.

With no stored mail at all there is nothing to seed from, and the first poll is the bounded backfill it always was.

**What the seed misses.** It goes by the date a message was _received_. A message received earlier than that and
labelled _after the old transport's last poll_ is not in the window, and the new cursor starts after it was labelled.
To close that gap, run one poll on the old transport just before switching, or
`npm run inbox -- poll --since <date>` after. The first poll prints the date it was seeded from, and this advice.

## A poll that fails

Each message is stored before the next is read, and the cursor is saved after every page (`GMAIL_SWEEP_PAGE_SIZE`, 200).
A failed poll keeps what it stored. The next one lists ids from the last finished page and reads neither envelope nor
body of a stored message. The API's history comes as one batch, so there the listing repeats and only the reads are
saved. A message that is deleted or loses its label between the listing and the read is dropped, not a failure.

**Gmail's quota** is 6,000 units a minute per user since 1 May 2026 (15,000 before; both are in the project's console,
read 28 Dec). `messages.get` costs 20 units, 60 for a full message ([Google's table](https://developers.google.com/workspace/gmail/api/reference/quota)).
Every read is preceded by a label check, so one new message costs 120: about 50 a minute. The adapter waits and tries
again on that refusal, on 429, on 5xx and on a dropped connection: 2, 4, 8, 16, 32 s, then it gives up.

## What a re-read costs

Measured against the real mailbox on 28 Dec 2026 with `poll --dry-run --since` (headers only, nothing written):

| Re-read                 | Listed | Already stored | Your own sent mail | Triage calls |
| ----------------------- | ------ | -------------- | ------------------ | ------------ |
| The seed (since 22 Dec) | 0      | 0              | 0                  | **0**        |
| The whole label         | 521    | 488            | 33                 | **0**        |

A re-read costs **no triage calls** for mail already stored. The poll drops a known id before it fetches anything, and
triage only runs on messages it has just stored. Only mail in the label that was never stored costs calls, and today
there is none.

The cost would be real only if the ids did not match. All 521 would then look new, and at the rate of the stored mail
(141 of 492 messages needed a model, the rest are decided by rules) that is about 141 triage calls and 488 duplicates.
That is why the id conversion is tested, and why the live comparison should run before the first real switch.

## Expired history

Google keeps history "typically" a week, sometimes hours. After a longer break `history.list` answers 404 for the
stored `historyId` (checked on the real mailbox, 28 Dec). That is expected, not a failed poll: the adapter takes a new
`historyId` and lists the **whole label**, ids only. Not mail since a date: a message received long ago and labelled
during the break would not be in that, and nothing would say so. The whole label is six list calls for today's 521
messages. What is stored is not read again, so by the table above it costs no triage call except for new mail.

It never looks like a normal run. The log says it, with the reason, as it happens. The poll's report, the daily report
and the digest carry one line: `RESYNC, not a normal poll: ...`, how many were stored already and how many are new. A
resync that is interrupted is finished by the next poll, which says the same.

## Where the two transports differ

`npm run inbox -- compare-transports` fetches the same real messages through both adapters and compares every
canonical field, then the body split. It prints no mail content and writes nothing. It exits 0 when every difference is
one of the seven below **and its explanation holds for that message**, and 1 on anything else: another field, any part
of the split, or received times more than 2 s apart. The accepted fields are listed in the output with their reasons.

Run on 28 Dec over the whole label, and it passes: both list the same 521 messages, 33 of them your own sent mail. All
488 others have an identical body split, received times at most 1 s apart, and Google's own `Received` header. Two of
the seven were found by that run and not by the newest 50: `inReplyTo` in 4 messages, `listUnsubscribe` in 7.

| Field                        | IMAP                                                                                                     | API                                                                                                                                                                                                                                                                                                                                                                           | Read after ingestion by                                                                                                                                                                                                                    |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `labelIds`                   | system labels as `\Inbox`, `\Important`                                                                  | `INBOX`, `IMPORTANT`, and also `UNREAD`, `CATEGORY_*`                                                                                                                                                                                                                                                                                                                         | nothing. Your own labels, `SENT` and `DRAFT` are the same in both                                                                                                                                                                          |
| `headers.replyTo`            | always present: the server repeats `From` when there is no `Reply-To` (all 492 stored messages have one) | only when the message has the header                                                                                                                                                                                                                                                                                                                                          | reply drafts, which fall back to `From`: the same recipient                                                                                                                                                                                |
| `attachments[].sizeBytes`    | the encoded size, about a third larger                                                                   | the decoded size                                                                                                                                                                                                                                                                                                                                                              | `inbox show` prints it                                                                                                                                                                                                                     |
| `receivedAt`                 | INTERNALDATE: when Google received it                                                                    | the date in the `Received` header of `mx.google.com`, Google's own server, looked for in the top two (the one above it is an internal hand-over, up to 14 s later; lower ones came with the message). `internalDate` is documented as the receipt time, but on this mailbox it equals the sender's `Date` header (up to 485 s off, and unbounded), so it is only the fallback | sorting, last contact, tasks, the first-run seed, the time in a draft's quote line. Accepted within 2 s                                                                                                                                    |
| `bodyText`, before the split | spaces at the end of a line are dropped (imapflow's quoted-printable decoder)                            | they are kept                                                                                                                                                                                                                                                                                                                                                                 | nothing: in 5 of 50, all HTML mail, and normalisation removes them, so the stored text is the same                                                                                                                                         |
| `headers.inReplyTo`          | filled in from `References` when the message has no such header (Google Docs shares)                     | only when the message has the header                                                                                                                                                                                                                                                                                                                                          | nothing: a reply's own header is the original's Message-ID (`parked/drafts/threading.ts:74`), and threads go by Gmail's thread id. Accepted only when IMAP, asked for the raw header, says there is none, and its value is in `References` |
| `headers.listUnsubscribe`    | a MIME-encoded header stays encoded                                                                      | decoded                                                                                                                                                                                                                                                                                                                                                                       | the rules, for whether it is there. Accepted only when it is there in both                                                                                                                                                                 |

**The time of receipt when Google's header is missing.** The API adapter then uses the topmost `Received` header, and
`internalDate`, the sender's clock, only when there is none to read. The second is right for your own sent mail, which
nobody delivered. For a received message either one is a warning in the log, and the comparison counts and names every
such message and fails, even if the time happens to be right: a change to Google's header would show there first.

## Access

- The scope is `gmail.readonly` and no other. The HTTP client can only issue GET.
- `gmail.readonly` reaches the whole mailbox, as the app password does, so the two-label model is enforced in the
  adapter: a listing requires a configured label; every message is checked to carry the label before its body is
  asked for; a candidate's fetch names the fields it wants, because Gmail's metadata format otherwise includes a
  snippet of the body.
- This reverses the 19 Nov decision to have no OAuth in the code. The source scan that enforced it now holds OAuth to
  the files that need it, and still refuses any scope but `gmail.readonly`.
- **Gmail drafts (M4b) are off** since 30 Dec: they were the one write, over IMAP. Nothing needs `IMAP_APP_PASSWORD` under
  `gmail_api` except `compare-transports`. `IMAP_USER` is still the organiser's own address.
- **The refresh token.** The Google app is External and "In production", unverified (Audience page, read 28 Dec), so the
  7-day expiry of "Testing" does not apply. Google does not say whether a token issued before publishing keeps it: if the
  sign-in came first, run `npm run gmail-auth` once more. A token also stops working after 6 months unused, or when the
  Google password changes.
