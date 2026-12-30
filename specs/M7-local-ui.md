# M7 — Local UI over the event record (scope, proposed: no code yet)

## What I found that shapes this

Read before the rest: three things in the current code change what this milestone is.

1. **Most of the record has no source today.** `FieldSource` is stored in two places only: `capacity.source` and
   `contactDetails[].source`. Date, times, city, venue, co-hosts, talks, listing, run of show and outcome are written
   with no record of where they came from: by `event set`, `event import`, `event suggest` (all but capacity),
   `applyNote` (all but capacity and contact details) and the planner. The "beside every value" screen therefore needs
   a **provenance ledger** first (below). Without it the page would mark nearly everything "no source", correctly.
2. **The app listens on every interface today.** `src/main.ts` calls `app.listen(config.PORT)` with no host, so
   `/health` is reachable from the LAN now. This milestone fixes that before any private data is served.
3. **Pending state is already in Mongo, but shaped for one surface.** `telegram_notes` holds the note, the proposal,
   the questions, the ticks and the event version. The bot keeps nothing else in memory. What ties it to Telegram is
   the schema (`updateId`, `chatId`, `messageId` required; a unique index on `updateId`), the one global "next message
   is the title" state, and the fact that nothing tells a Telegram message that its note changed elsewhere.

## Architecture

### One service, two transports

A new Nest module, `IntakeModule` (`src/intake/`), holds the whole note pipeline. Its one public service is
`ProposalService`:

| Method                                      | Does                                                                                         |
| ------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `submitNote({ text, surface, origin })`     | bank-detail refusal, store, extract (model), match event, build proposal, questions          |
| `act(id, action, expectedVersion, surface)` | every button: tick, answer, Yes/No on an event, Other event, New event, title, Write, Cancel |
| `open()` / `get(id)`                        | open proposals and one proposal                                                              |
| `view(proposal)`                            | a surface-neutral view: the text and the actions (label + action + version)                  |
| `preview(text, at)`                         | what `telegram dry` prints today                                                             |
| `resumeStuck()`                             | notes left in `reading` or `writing` by a crash: extraction re-run, or reported              |

`view()` is the one renderer. It turns today's `renderFields` and `keyboardFor` into data. Telegram turns the actions
into `callback_data`; the page turns them into `<button>`s. The words are the same on both surfaces because they come
from the same function.

The pure pieces already live in `src/telegram/`: `proposal.ts`, `questions.ts`, `event-match.ts`, `note-values.ts`
and `apply.ts`. They move to `src/intake/` unchanged. The orchestration in `bot.ts` (`onNote`, `route`, `askEvent`,
`propose`, `step`, `onTitle`, `onButton`) moves into `ProposalService`.

**How the bot reaches the service:** the bot stays a separate process (`npm run telegram`). It boots a Nest
_application context_ (the way every script already does through `runCli`) and calls `ProposalService` in-process.
The context has no HTTP listener. The two processes share Mongo, not each other. So:

- the page works without the bot running;
- the bot works without the web server running;
- there is no second implementation, and no HTTP hop that would need its own auth.

I rejected the alternative of a bot that forwards over HTTP to the app: then the bot would stop whenever the app is
down, and a loopback API would need a token. If you want one process for everything later, a flag that starts the
poller inside the app is a small addition, since the service does not change.

### Two processes, one proposal: concurrency

Each proposal is one document with the repositories' optimistic `version`. Every `act()` carries the version the
surface rendered. A different version is refused, and the caller gets the current view back. Write is a
compare-and-set from `ready` to `writing` (one winner) before `applyNote` runs, then `written`. Today Write is
protected only by the bot handling updates one at a time, which no longer holds with two writers. Extraction and
resume run under the existing `MongoThreadLock` (`graph_locks`), keyed `proposal:<id>`.

MongoDB here is standalone, so change streams are not available. Both surfaces learn about changes by polling a
cheap query: `version` greater than the last one they saw, on an index.

### Telegram learns about changes made elsewhere

A second loop in the bot process, every 3 s, separate from the 50 s long poll:

- a proposal with no Telegram message (written on the laptop): the bot sends a new message, "Note from the web,
  16 Dec 14:02: «…»", with the same buttons;
- a proposal whose `version` is newer than the Telegram message's `renderedVersion`: the bot edits the message. Written
  or cancelled elsewhere: the buttons are removed and the text says where it was settled.

### The queue does not assume notes

The collection is `proposals`, not `telegram_notes`:

```
{ _id, version, createdAt, updatedAt,
  producer: 'note' | 'receipt',          // later: 'mail'
  state, eventId?, baseVersion?, expiresAt,
  payload: { kind: 'note', text, receivedAt, extraction?, fields[], questions[], candidates[], candidateAt?,
             newEventTitle?, notes[] },  // the M6 shape, unchanged
  origin: { surface: 'telegram', updateId, chatId, messageId } | { surface: 'web', clientId },
  surfaces: { telegram?: { messageId, renderedVersion } },
  history: [{ at, surface, action, detail }],   // the feed reads this
  result?: { writtenAt, versionAfter, written[], skipped[], partial?[] } }
```

`producer` and `payload` form a discriminated union with one member in this milestone. The queue endpoints, the
history, the version, Write's compare-and-set and the Telegram sync are all producer-agnostic. `apply` and `view`
dispatch on `producer`. Mail and receipts each add a payload kind, an apply and a view, and nothing else.

### Provenance ledger (new: the main screen depends on it)

Collection `record_changes`, append-only, one document per write to an event or an organisation:

```
{ entity: 'event'|'organisation', entityId, versionBefore, versionAfter, at,
  via: 'note'|'receipt'|'typed'|'import'|'planner'|'speakers'|'inbox'|'seed'|'migration',
  proposalId?,
  changes: [{ path: 'capacity' | 'venue.mode' | 'speakers.<speakerId>.durationMinutes' | 'expenses.3' | …,
              before?, after?,
              source: { kind: 'note', proposalId, quote, surface }
                    | { kind: 'telegram', noteId, quote }          // M6 records, read as they are
                    | { kind: 'mail', messageId, quote }
                    | { kind: 'receipt', proposalId?, path }
                    | { kind: 'typed', command }                   // "typed, npm run event -- set … --value 60"
                    | { kind: 'import', file, paragraph?, line? }
                    | { kind: 'planner_brief' }
                    | { kind: 'agent', name }                      // the speakers pipeline, the inbox linker
                    | { kind: 'seed', file } }] }
```

**Every write declares itself, or it is refused (decision 3).** The events and organisations repositories refuse an
`insert` or update that runs outside a declaration. The declaration is `declareWrite({ via, source, byPath? }, fn)`,
carried in `AsyncLocalStorage`, so the check sits in the repository and does not depend on callers remembering it.
The declaration does not have to be a human one:

- a hand-run command declares `{ kind: 'typed', command }`, the command line as typed, with no `--value` hidden;
- the importer declares the file, plus the paragraph and line each value came from (it already holds them, in
  `Proposal.options[].sources`);
- the planner declares `planner_brief`, and the speakers pipeline and the inbox linker declare themselves;
- the Telegram or web write declares the note, field by field, each with its own span (`byPath`);
- `event suggest` declares the mail and the sentence it already shows.

A write with no declaration at all throws `UndeclaredWriteError` and writes nothing, so no new write path can appear
silently. The repository then diffs before and after, and writes one ledger entry per changed path, keyed by
`(entity, entityId, versionAfter)`, which is unique. A changed path that the declaration does not cover, with no
`byPath` and no default, is refused too.

**No transaction is available,** so the ledger entry is written **first**, then the record (30 Dec 2026; before, the
other way round). Stopped between the two, it leaves an entry for a version the record never reached, not a value with
no source. Such an entry is the source of nothing: readers take only entries up to the record's version, and the feed
shows it as NOT written. The index allows one entry per version, so the next write to that record takes its place and
keeps the attempt under `earlier`: at once when the record refused the write, after a minute when the process died.

Within that minute a write waits two seconds, then is refused (`WriteUnderWayError`). The bot says so in a message: what
was being written, that the ticks are kept, and to press Write again. Two live writers do not meet this: a claim is held
for milliseconds, and the second waits, reads again and writes. A proposal left `writing` by a process that died is
settled as `failed` by the bot after a minute. `organisation-remove` keeps the same order: recorded, then deleted.

**Each co-host has its own source** (30 Dec 2026): its path is `coHostOrganisationIds.<id>`, and the page has a row for
each. Entries of before hold the whole list; they are read as what they added and took off, so nothing was migrated.

**How the page finds a value's source:** the newest ledger change on that path, or on the nearest parent path,
whose `after` equals the current value. Otherwise the value shows **no source**.

**Existing data (decision 2): no backfill.** History is not reconstructed by matching values. What the record
already stores is shown as it is: `capacity.source` and `contactDetails[].source` stay sources, because they were
recorded at write time. Everything else written before this milestone (the February capacity 60, every imported
field) shows **no source** until it is written again.

One exception, also recorded at write time (16 Dec): an M6 note in state `written` stored its confirmed fields
("confirmed fields are written, nothing else"), each with its span, and when it was written. `migrate-telegram-notes`
puts that in the ledger, `via: 'migration'`, at the note's write time, with no value before. It reads each value from
the event only if nothing has written to the event since: its version is the note's base version plus one and its last
update is the note's write. Otherwise the note is skipped with its reason. Organisations a note created are not covered,
because the note did not record their ids.

## Serving

- `app.listen(PORT, '127.0.0.1')`, hard-coded. There is no environment variable for the host, so it cannot be
  configured wider. `main.ts` checks `server.address()` after listening and exits if it is not `127.0.0.1`.
- **Host check:** a request whose `Host` is not `127.0.0.1:<PORT>` or `localhost:<PORT>` gets 421. Binding to loopback
  alone does not stop DNS rebinding, where a web page I visit reads this API through a hostname that resolves to
  127.0.0.1.
- **Writes (`POST`) need `Origin` equal to the page's own origin** and `Content-Type: application/json`, so another
  site's form cannot post a note. There are no CORS headers at all.
- **Page headers:** `Content-Security-Policy: default-src 'self'; frame-ancestors 'none'; object-src 'self'`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` on `/api`.
- **One static file:** `web/index.html`, with its script inline in a `<script>` that the CSP allows by hash. A Nest
  controller serves it from disk. There is no build step and no new dependency. Every string from the record, from
  mail or from a note is inserted with `textContent`, never `innerHTML`, because a mail sender's name is untrusted.
- Open it at `http://127.0.0.1:3000`. On macOS, `localhost` may resolve to `::1` first, and nothing listens there.

### Receipts: no path ever comes from the client (decision 1)

The page asks for "the receipt of line 3" (`GET /api/events/:id/expenses/3/receipt`) or "orphan receipt 2" (index
into the server's own listing). No client string reaches the filesystem, so there is nothing to validate on input.

The path the server reads comes from the record, or from its own `readdir`. It is still checked, because the record
is data that tools wrote: `realpath(<root>/<line.receipt.path>)` must lie inside
`realpath(<root>/private/events/<id>/)`. Realpath follows symlinks, so a symlink pointing out is caught. The file
must be a regular file. If not, the line shows "receipt outside the event's folder: not served", and the endpoint
returns 404. A missing folder is never created on a read: today's `receiptsDir()` runs `mkdirSync`, so reads get a
non-creating function. The file is sent with its type sniffed from the first bytes (PDF, JPEG, PNG, HEIC), with
`Content-Disposition: inline` and a `sandbox` CSP.

### Receipts arrive through the bot or the page (decision 4)

A photo or a file sent to either surface is a receipt. It is **another producer into the same queue**
(`producer: 'receipt'`):

1. The bytes are saved at once into `private/events/_inbox/<proposalId>.<ext>`, through the same write guard. The
   event is not known yet. On Write the file moves into `private/events/<eventId>/receipts/`; if the write fails it
   moves back, so the folder never holds a receipt without its line. A receipt cancelled before Write stays in
   `_inbox/`. It is listed with the orphans wherever they are listed (`event expense <id>` and the page's expenses
   screen): under the event its proposal named, or, if none was named, under every event, labelled "in the inbox for
   no event". A file of a proposal still in the queue is not an orphan. An inbox orphan is served by its place in the
   server's own list, like any orphan, and only if it resolves inside `_inbox/`.
2. Reading is the existing pipeline: `receiptText` → `looksLikeReceipt` → `readReceipt` (model) → `planReceipt` →
   `describeParts`, with the pins. The one change is `receiptText`, which also reads an image (JPEG, PNG, HEIC) with
   the same Vision OCR it already runs on a scanned PDF. An image is always `read: 'ocr'`, with the OCR warning.
3. **Which event (decision 5):** the same as notes. A receipt dated on an event's local day is proposed against that
   event, "matched by the receipt's date". Otherwise there are buttons, one event at a time, nearest active
   (not cancelled) event to the receipt's date first, or to today's if it has none; then Cancel. A date that reads
   two ways ("03/04") is a question with both readings, never a guess. That is the same rule as `--date-order`.
4. The proposal is the draft row: date, merchant (and the issuer, when the form shows a platform), description,
   category with its rule, amount, flags. Write appends the expense line through `EventAdmin` with
   `{ kind: 'receipt', proposalId, path }`. "Already in the record" (same file hash, or same issuer, date and printed
   total) is shown, and Write is refused for it.
5. Both a Telegram photo and a Telegram document are accepted. **The first time** a photo arrives, and once only
   (a flag on the bot's cursor document), the bot says: "Sending a receipt as a file, not a photo, keeps its quality,
   and it reads better."
   **And every time** a photo reads back fewer than 3 lines with text (Telegram shrinks photos; a long receipt can
   come back as its store name alone), nothing is read further or proposed: the bot says outright that it was sent as
   a photo and asks for the same receipt again as a file. The proposal is cancelled and its file stays in `_inbox/`,
   listed with the orphans. A file, from either surface, is never held to this rule.
6. Telegram's own limit of 20 MB per file applies. Anything else (voice, video, sticker) gets "text, a photo or a
   file only".

The CLI `event receipts --dir` / `expense accept` stays as it is.

### Bank details on receipts (decision 6)

Receipt text goes to the model **unchanged**: `maskReceipt` masks the customer, emails and phones, as it does today,
and **not** bank details. A merchant's IBAN on an invoice is a payment address.

Storage is a different matter. The guard is a pattern check and cannot tell your IBAN from a merchant's, and every
stored string goes through it. So the raw receipt text is **never stored**: a receipt proposal keeps only the model's
structured reading and the draft row. If a value in those holds something shaped like a bank detail, the proposal is
`failed` with "the reading holds something shaped like a bank detail: not stored", and the file stays where it is. The
receipt file itself is binary under `private/`. Text scans do not read it (`BINARY_PATH`), and it is never
committed.

## Endpoints

Everything is a `GET` except the three chat writes.

| Endpoint                                                                              | Returns                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                                                                               | the page                                                                                                                                                                                                                                                   |
| `GET /api/events`                                                                     | `[{ id, title, date, localDay, phase, city, coHosts: [name], readiness: { blocked, ready, done }, cancelled }]`, newest first, undated events last                                                                                                         |
| `GET /api/events/:id`                                                                 | the record in groups (event, venue, listing, speakers and talks, run of show, outcome). Each value: `{ path, label, value, display, source: Source \| null, sourceNote? }`, empty fields included as `value: null`                                         |
| `GET /api/events/:id/brief`                                                           | `{ text }`: `renderBrief(ctx)`, the same function `event brief` prints                                                                                                                                                                                     |
| `GET /api/events/:id/readiness`                                                       | `{ items: Readiness[], text }`: `readiness(ctx, now, receiptsState)` as JSON, and `renderReadiness` of the same list                                                                                                                                       |
| `GET /api/events/:id/expenses`                                                        | `{ lines: [{ date, merchant, issuer?, description, category, amountCents, currency, reimbursable, reasons, receipt: { name, servable, read, printedTotal, lines } }], totals: expenseTotals(), orphans: [name], draftPending }`                            |
| `GET /api/events/:id/expenses/:n/receipt`                                             | the receipt of line n (1-based), read from the record                                                                                                                                                                                                      |
| `GET /api/events/:id/orphans/:n`                                                      | orphan receipt n, from the server's own listing                                                                                                                                                                                                            |
| `GET /api/events/:id/feed`                                                            | in time order: proposals for this event (note text and date, each proposed field with its span, each tick, answer or decline with its surface, Write with `versionAfter`) interleaved with ledger entries made outside proposals (`via: cli`, `import`, …) |
| `GET /api/feed`                                                                       | the same, for notes with no event: cancelled, expired, still asking which event                                                                                                                                                                            |
| `GET /api/queue?after=<version>`                                                      | open proposals with `view()`, and the highest version seen. The chat polls this every 2 s                                                                                                                                                                  |
| `POST /api/notes` `{ text, clientId }`                                                | `ProposalService.submitNote`. Returns at once, in state `reading`. `clientId` makes a double submit one note                                                                                                                                               |
| `POST /api/receipts` (raw body, `Content-Type` image/* or application/pdf, max 20 MB) | `ProposalService.submitReceipt`                                                                                                                                                                                                                            |
| `POST /api/proposals/:id/actions` `{ action, version }`                               | `ProposalService.act`. A stale version returns 409 with the current view                                                                                                                                                                                   |
| `GET /health/live`, `/health/ready`                                                   | unchanged                                                                                                                                                                                                                                                  |

## Screens

1. **Events:** one table, newest first. Cancelled events are grey and struck through, still listed. The readiness
   column is the same `readiness()` counted by state: empty for a cancelled event, and for one that is over only the
   closing form, the expense report and what was recorded as produced.
2. **One event:** grouped as the brief is grouped. Beside each value is a small source tag: "note 3 Dec" (hover: the
   note, with the span highlighted), "mail · Ana Silva · 12 Nov" (hover: the sentence), "receipt" (opens the file),
   "you", "import · para 14". **A value with no source has a red "no source" tag, and the value itself is outlined.**
   An empty field reads "(empty)" in grey. The two never look alike. Next to the title is a "Brief" button that opens
   the rendered brief in a panel.
3. **Readiness:** one block per consumer in `CONSUMERS` order: state, position against the guidance date,
   `blockedBy` with "your work", "the tool's" or "the event day", and `how` when there is a command. Below it, the
   same `renderReadiness` text that `missing` prints, collapsed, so any difference is visible.
4. **Expenses:** the lines in a table. When the issuer differs from the merchant, "issued by Bolt Operations OÜ" is
   shown under the merchant. Clicking a line opens its receipt in an `<iframe>` beside the table. Below: totals and
   orphan receipts (openable).
5. **Feed:** the per-event feed above, and a global one.
6. **Chat:** a text box and the open proposals as cards, each the `view()` text with its buttons. A title request
   shows a text field on that card.

## Pending state: how it is keyed and stored

- Collection `proposals`, keyed by `_id`. Unique partial indexes on `origin.updateId` (Telegram) and `origin.clientId`
  (web), so a note redelivered by Telegram or resubmitted by the page is the same proposal. Index on
  `{ state, version }` for the queue poll.
- States: `reading` (model call running) → `asking_event` → `awaiting_title` → `asking` (questions) → `ready` →
  `writing` → `written`; also `cancelled`, `expired` (24 h after `receivedAt`, as today), and `failed` (could not
  read, or stopped part-way, with the list of writes already done).
- `version` is the revision both surfaces render from and send back.
- **Migration:** `telegram_notes` is copied into `proposals`, with `origin.surface = 'telegram'` and the Telegram
  message id in `surfaces.telegram`. `telegram_notes` is left in place and read by nothing. Nothing is deleted.
- `telegram_cursor` stays as it is. It belongs to the bot.

## What moves out of the bot, and what stays

**Moves to `IntakeModule`:** refusing a note with a bank detail, storing the note, the model call (`extractNote`),
matching the event, the order of questions, re-proposing for Other event, New event and its title, every button's
effect, Write, the 24 h expiry, the "replaces:" and "from your words:" rendering (as `view()`), `/events`, `/missing`,
and `telegram dry` (which becomes `preview()`). The `world` that `scripts/telegram.ts` builds by hand (events,
organisations, speakers, missing) becomes a provider.

**Stays in the bot:** `getUpdates`, the cursor, the 24 h gap warning at startup, the owner and private-chat filter,
replies to edited messages, photos and voice, parsing `/commands`, turning view actions into `callback_data` and back,
`sendMessage`, `editMessageText` and `answerCallbackQuery`, which Telegram message belongs to which proposal, the 3 s
sync loop, and `whoami`.

## What the page shows when there is little or nothing

- **Mongo is down:** every `/api` call returns 503 with "MongoDB is not reachable". The page shows that in a banner
  and nothing else. It never shows stale data.
- **Mongo is empty:** Events reads "No events yet. Write a note in the chat; if it names no event, it offers New
  event." The feed is empty, and the chat works.
- **An event with only a title and a phase:** every group lists its fields as "(empty)". Readiness shows every
  consumer blocked, with what must exist first. Expenses reads "No lines" and has no orphans; the receipts folder is
  not created. The feed is empty, or shows only the creation entry (`via` and its source).
- **A field with a value and no ledger entry, or a source stored at write time:** red "no source". The page test is
  built around this case.

## Tests

The tests you listed, and how each is asserted:

- **No write path of its own.**
  (a) A boundary test, like `event-model-boundary.test.ts`: nothing under `src/web/` imports a repository, `EventAdmin`,
  `applyNote` or the ledger. It may import `ProposalService` and a read-only `RecordQueries`.
  (b) At runtime, every repository is wrapped with a recorder that notes each write and whether it ran inside a
  `ProposalService` call (an `AsyncLocalStorage` mark set at the service's entry). Every route is exercised: `GET`s
  record zero writes. Each `POST`'s writes all carry the mark.
  (c) The same note goes through the Telegram adapter (a fake update and fake taps) and through the page's `POST`s.
  The test asserts the same `ProposalService` methods with the same arguments apart from `surface`, and identical
  record, organisation and ledger documents afterwards.
- **Pending state survives restarts:** a proposal mid-question survives closing and re-creating the bot's context,
  then the app. The next tap or `POST` continues from the same question. A proposal left in `reading` is finished by
  `resumeStuck`.
- **Confirmed on one surface, gone from the other:** Write through the web, then run one sync tick. The fake Telegram
  sees `editMessageText` without buttons, and a late Telegram tap gets "Already written on the web". The reverse:
  `/api/queue` no longer lists it.
- **Receipt outside the folder is refused:** a line whose stored path is `../…`, an absolute path elsewhere, a path
  into another event's folder, or a symlink in the folder that points out. Each gets 404, and the line is marked. No
  endpoint takes a path.
- **Only 127.0.0.1:** `server.address().address === '127.0.0.1'`. A connection to every non-loopback address from
  `os.networkInterfaces()` and to `::1` is refused (ECONNREFUSED).
- **No-source event renders:** an event with values and no ledger entries returns 200. Each value has `source: null`,
  and the HTML marks it, checked with the DOM in the page test.

Beyond your list:

- A `Host: evil.example` request gets 421. A `POST` with a foreign `Origin`, or with `text/plain`, is refused.
- A mail sender, a note or a merchant with `<script>` or `<img onerror>` is inert in the page.
- Two surfaces press Write at once: exactly one `applyNote`, and no duplicate organisation.
- A stale version on a tap from either surface is refused and re-rendered. "Other event", which rebuilds the field
  list, followed by an old tap on field 3, ticks nothing.
- A note with a bank detail from the page: not stored, not sent to the model. This is the same test as Telegram's,
  through the service.
- Expiry after 24 h, on the web.
- The ledger: every declared write records each changed path with its source. A write with no declaration throws
  `UndeclaredWriteError` and leaves the record unchanged, in the Mongo repository and in the in-memory fake.
- Parity with the CLI: `/brief` text equals `event brief`, and `/readiness.text` equals `event missing`, for the
  fixture events.
- `callback_data` with the version stays within Telegram's 64 bytes.
- The migration from `telegram_notes`: the counts match, and a pending note continues after it.
- A `GET` never creates a folder under `private/`.

## What cannot move without changing behaviour

1. **"The next message is the title."** Today one global `awaiting_title` state captures the next plain message, and
   a new note cancels the wait. With two surfaces, a title asked on the laptop would swallow the next note sent from
   the phone. Proposal: the title belongs to its proposal. On the web it is a field on the card. On Telegram it is the
   next message only if the title prompt is the newest bot message there; a reply to the prompt message always works.
   A new Telegram note cancels only a wait that Telegram started.
2. **Taps are checked against a version.** Today a tap always applies, which was safe because one message showed one
   state. Now a tap on a message that changed on the laptop is refused with "changed elsewhere", and the message is
   redrawn.
3. **The bot speaks without being spoken to.** The sync loop sends messages for notes written on the web and edits
   messages for proposals settled elsewhere. Today the bot only ever answers.
4. **A Telegram note is no longer the only kind.** `FieldSource.kind = 'telegram'` would be untrue for a note typed on
   the web. A new `kind: 'note'` (with `proposalId` and `surface`) is added. Records that already say `telegram` stay
   as they are and are displayed the same way. The record is not rewritten.
5. **Write gets a `writing` state.** A crash between that state and `written` leaves the proposal visibly `failed`,
   with the ledger entries that did land. Today a crash at that point leaves `pending`, and pressing Write again could
   write twice.
6. **Notes from the web are not redelivered.** Telegram re-sends an update that was not acknowledged; the page does
   not. So a crash during the model call needs `resumeStuck()` at startup of either process. Today the cursor does
   that job.
7. **Every write declares a source.** CLI commands record themselves as `typed, <command line>`, with no flag to
   add. A test, a script or a future path that writes without a declaration is refused.

## Decisions (16 Dec)

1. Receipts are in this milestone. The client never sends a path.
2. No backfill. Values written before the ledger show "no source".
3. Every write declares its source, human or not. An undeclared write is refused. A hand-run command records the
   command.
4. Receipts arrive as a photo or a file, on either surface, and go into the same queue.
5. Which event a receipt is for: matched like a note, otherwise buttons, nearest active event first.
6. Receipt text goes to the model with bank details unmasked. Storing them stays refused everywhere.
