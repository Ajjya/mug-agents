# Data handling: what is sent to a model provider

Prompts carry the fields a node needs, not whole records. No attendee or speaker email address,
phone number, id or message body goes into a prompt unless that node's job requires it. **Keep this
file current whenever a node is added or its prompt changes**; a node that needs more must say why
here first.

Provider for every node today: **Ollama Cloud** (`https://ollama.com/v1`). Ollama states that it
processes prompts and responses to answer requests and does not use them for training; see its
privacy policy. Authentication: bearer API key (`OLLAMA_API_KEY`), sent only in the `Authorization`
header, never logged, never in an error message or a thrown error's properties.

Logs record node, model, attempt, token counts, latency and outcome per call. They never contain
the prompt, the raw model output or any credential.

| Node (milestone)         | Sent to the provider                                                                                                                                                                                                                                                                          | Never sent                                                                                                                                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `generateTimeline` (M1)  | Brief theme, format, capacity, co-host **name** (if given), organiser free-text notes (if given, fenced as untrusted data), the nine milestone keys/labels and their code-computed dates, the JSON Schema of the expected answer.                                                             | Event/Task ids, `eventId`, versions, timestamps, speaker or organisation records, any email or phone number the system holds.                                                                                |
| `generateChecklist` (M1) | The same brief fields and milestone dates, plus the model's own timeline goals (one short sentence per milestone), the allowed owner roles and the JSON Schema.                                                                                                                               | As above.                                                                                                                                                                                                    |
| `suggestSpeakers` (M3)   | The topic; the speaker **directory** restricted to speakers who have evidence in the retrieved chunks (id, name, topics: no email, no links); the retrieved **public** chunks (text, id, kind, date, speaker id), fenced as untrusted data.                                                   | Personal-classified chunks (the search scope is `public`), speaker emails or contact details, any other speaker.                                                                                             |
| `triage` (M4a)           | The **redacted** body of one email that you labelled `mug-agents` (quoted history, signature, phone numbers, postal lines and email addresses removed; at most `TRIAGE_MAX_CHARS`), fenced as untrusted data, plus the attachments' **kinds** (MIME types) and the JSON Schema of the answer. | The full body, any `mug-maybe` (candidate) thread, any unlabelled mail, subjects, sender and recipient addresses and names, attachment filenames, headers, ids, the speaker, event and organisation records. |
| `task_extract` (M4c)     | The **same redacted body** triage was given (the stored `bodyRedacted`, masked again at the call), of a message whose triage says `action_required` and that names you in To or Cc (not only a list or Bcc), fenced as untrusted data, plus the JSON Schema of the answer.                    | The full body (`bodyText`), attachments and their kinds, and everything triage never sends: subjects, addresses, names, headers, ids, records.                                                               |

## Inbox triage (M4a): labelled mail leaves the machine

**This is a change from the project document, which assumed a local model for mail.** The machine cannot run a
generation model, so triage goes to Ollama Cloud like everything else generative. The consequence, stated
rather than absorbed: the redacted text of mail you have labelled `mug-agents` is sent to Ollama Cloud. What
limits the exposure is the scope below, not the redaction.

**Decision (2026-11-18): two labels, two levels of trust.** The mailbox is your personal one, and an IMAP app
password reaches all of it, so what the system reads is decided by this code and by a human, never by a pattern.
Each label is a Gmail IMAP **folder**, the folder is the scope, and `INBOX` and `[Gmail]/All Mail` are never opened
(2026-11-19: the transport moved from the Gmail API with OAuth to IMAP with an app password; the two-label model
did not change. 2026-12-30: the Gmail API, `gmail.readonly` only, is the default again, and IMAP the alternative):

| Label (config, required, no default, must differ) | Applied by                                   | What the system may do                                                                                                                  |
| ------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `GMAIL_LABEL` (`mug-agents`)                      | the `+mug` filter, or you by hand            | fetch the full body, redact it, triage it (a provider call), link it                                                                    |
| `GMAIL_CANDIDATE_LABEL` (`mug-maybe`)             | loose filters (`from:meetup.com`, a keyword) | **envelope only** (subject, sender, date): no body is fetched and no model is called. Nothing more happens until you `admit` the thread |

A thread labelled both is admitted. Once any message in a thread carried `mug-agents`, or you admitted it, its other messages that sit in a
label folder are in scope; a later reply that carries **no** label is not reachable at all (it lives only in INBOX / All
Mail, which are never opened). `exclude-thread` revokes admission, permanently, until undone. Dismissing a candidate refuses the _loose_ label for good; labelling the thread `mug-agents` afterwards is a deliberate, stronger decision and admits it (confirmed 2026-11-18).

What this means for the provider:

- **Sent:** one prompt per labelled message: the instructions, the redacted body, the attachment kinds, and the
  schema. Nothing is sent for an unlabelled message, a candidate thread, a dismissed or excluded thread, or the
  mailbox at large. This is asserted in tests that count model calls and compare the recorded request with the stored
  redacted text.
- **Stripped first, deterministically, in code (`src/inbox/redact.ts`):** quoted history (the standard reply
  markers in English, Portuguese, French and Spanish, `-----Original Message-----`, Outlook header blocks, `>`
  lines), the signature after `-- `, phone numbers, postal-address lines and email addresses. The text is then bounded
  to `TRIAGE_MAX_CHARS`, cut from the end with a marker. The redacted text is stored beside the full body, so the
  eval and any dispute can see exactly what the model was given.
- **Exclusion holds at the moment of the provider call.** A message stored while the provider was down stays pending;
  if its thread is excluded afterwards, it is not triaged (the check is made when the call would be made, not when the
  message was stored), `retry-triage` refuses it, and `export-golden` skips it. Tested by counting model calls.
- **Admission needs a confirmed label.** A thread is admitted by the label only after the body that comes back
  confirms it (or by an earlier admission). A label seen in the envelope and gone by the fetch admits nothing. The candidate label is verified in the message's own envelope too: a wrong listing
  cannot put a private message's subject or sender into `candidate_threads`.
- **A folder is opened read-only, and only if it is one of the two configured labels.** `EXAMINE`, never `SELECT`;
  folder names come from `LIST`, and a configured label with no folder fails the poll before anything is listed;
  a label configured as INBOX or a `[Gmail]/...` folder fails the boot. The candidate fetch asks for the envelope and
  nothing else; the admitted fetch downloads text parts only, never an attachment.
- **With `MAIL_TRANSPORT=gmail_api` (M11; the default since 2026-12-30)** the same rules hold by other means: the OAuth scope is
  `gmail.readonly` and the HTTP client can only GET; a listing names one of the two labels; a message is checked to
  carry its label before its body is asked for; a candidate's request names its fields, so Gmail's body snippet is not
  sent. The refresh token is in `.env` only, and never in a log or an error. What goes to the model provider is the same.
- **Our own sent mail** (`SENT`, `DRAFT`) is skipped before any body fetch.
- **Errors:** a failed IMAP call throws a fresh error with an operation and a scrubbed message (the app password, in
  both spellings, and anything shaped like a `LOGIN` line or an `AUTHENTICATE PLAIN` payload removed: IMAP libraries
  echo the failed login); the original, which carries the command, is never attached.
- **Not stripped:** the substance. "I can't make it, I'm having surgery that week" is exactly what triage is for, and
  cannot be removed and still classified. Redaction is hygiene, not a guarantee; the guarantee is that you choose
  what the system sees.
- **Where the full body lives:** MongoDB (`inbound_messages`, classification `personal`, never embedded into the
  public corpus), behind one explicit accessor that only the inbox module and its CLI may call (a source scan
  enforces it). Nothing downstream ever reads it: the rest consumes the validated
  summary and domain fields. The parked Gmail drafts code (off) quotes the original under a
  reply; nothing in `src/` or `scripts/` can import it.
- **What the model can do:** nothing. The call has no tools, its output is validated against a strict schema that
  contains no ids, status values or normalised dates, and the summary changes no domain record (it raises a task for
  a human when something needs a decision). Fabricated `mentions` (spans not in the text) are refused and retried.
- **Mailbox access:** read-only, with no exception since 2026-12-30, when Gmail drafts (M4b) were switched off. The token's
  scope is `gmail.readonly`, and nothing in `src/` or `scripts/` can `APPEND`, `STORE`, `EXPUNGE`, copy, move, delete or
  change a flag (a source scan fails on any of them, in any file). With `MAIL_TRANSPORT=imap` the app password
  (`IMAP_APP_PASSWORD`) could write, and only the code does not; it is never logged, never in an error message or a thrown
  error's properties, and can be revoked at any time from your Google account.
- **Logs:** counts and flags only. When a message is dropped for lacking the label, nothing about it (no subject, no
  address) is logged.
- **The golden set:** real mail is exported anonymised (stable fictional names through a mapping file that stays out of
  git) and only into a path git ignores. The committed sample is fictional, and the check below
  holds it to that.

## Nothing real in a tracked file: the check, and what it cannot see

The repository is public. Two tests stand between it and your data, and both run with the unit tests:

- `test/unit/no-real-data-tracked.test.ts`: WHERE files are. Nothing under `private/` is tracked.
- `test/unit/no-real-content.test.ts`: what is IN them. It reads `private/` (receipts and photos too, through macOS),
  the settings in `.env` that differ from the example's, and the database, and looks for all of it in the name and every
  line of every tracked file, of every file about to be, and in the messages of commits not pushed yet. It fails with the
  file, the line and the words. It compares names of two words or more, titles, addresses, phone numbers, links, ids, five
  words in a row of a receipt line, six in a row of a mail, a note, a post or an abstract, and whole files.

It says what it could not read (a photo with no text in it is compared only as a whole file) and what it left out. A tracked
file it cannot read fails it, and so does a database it cannot reach. With no `private/` and no `.env`, as in a fresh clone,
it is skipped under the name NOT CHECKED.

**`private/` is where it learns what the real data looks like, never where it reports.** What it reports is always a tracked file.
A sentence the program itself writes into the record is not learned from there, or the program's own source would be a leak. Those are
`PROGRAM_WRITES`: one today, "sent by the organiser to the bot, <day>". It is left out only when it is the whole value; within anything longer
it was written by a person, and is learned. The pattern is made by the function that writes it, and a test fails when no tracked file has it any more.

**What it cannot see:** a paraphrase; a first name alone; an amount on its own (12.00 is anybody's); a name nothing here has
stored.

**It cannot tell a name that must be there from a name that leaked.** Both are a stored name in a tracked file. Your name
is in the licence, and in `src/inbox/anonymise.ts` because that function exists to recognise it. Only a person can say which
is which, so what belongs is written down in `ACCEPTED` (`test/support/real-content.ts`), each entry with why. An event's
date and the February title are there: a meetup's date and title are public the moment it is listed. The title is there a
second time with the deck's label before it ("event title: ..."): values side by side in a private JSON file are read as one
run of words, so the label and the title were learned together.

A comment that says test data is invented is not a control. Two said so over the figures of a real receipt. Do not write
one: the test says it, or nobody does.

## The event record (M5): three model calls, and one that is not

- **`event intake`:** the text you paste (a speaker's message, a venue's email) is sent to the model ladder after email
  addresses and phone numbers are masked in code. Postal addresses are NOT masked here: reading a venue's address is
  what you asked for. Every value that comes back must be a verbatim span of what was sent, or it is refused.
- **`event suggest`:** only the mail already linked to the event (M4d), and only its stored `bodyRedacted`: the same
  text triage receives, with addresses, phones and emails masked. Never the raw body (src/events/event-mail.ts is the
  one file of the event record allowed to read the inbox, and a source scan holds it to the redacted body). So a venue
  address written in mail is masked before it is sent and cannot be suggested; it comes from `intake` or `venue`.
- **`event import`:** reads your .docx locally, in code. Nothing is sent anywhere.
- **`event receipts`:** each receipt PDF's text is read locally (macOS PDFKit; macOS Vision OCR for a photographed
  receipt). A PDF that does not say it is an invoice or a receipt is never sent to the model, so the identity
  documents and decks that share a folder with receipts stay on the machine. Before the text is sent, code masks the
  customer block of a Portuguese invoice (Cliente, Morada, Local, C. Postal), a ride's start and end points (the
  organiser's home), a loyalty-card number and any email address. Phone numbers are not masked here: the pattern
  swallows printed dates. A second call sends the item names alone (no merchant, customer or amounts) for the
  description. The draft, the descriptions pinned to each receipt file's hash (`descriptions.json`) and, once accepted,
  the receipt files are kept under `private/events/<eventId>/receipts/`.
- **Bank details** are never stored: the event schema refuses an IBAN or a labelled account number in any field.

## Telegram intake (M6): your notes, from your phone

- **What leaves the machine:** each note you send the bot goes to Telegram (it is a Telegram message) and, once read,
  to the model ladder through speaker intake, **after** email addresses and phone numbers are masked in code. Masking
  no longer swallows dates: a phone number is 9 to 15 digits and never a date such as 2027-02-23 (this applies to
  `event intake` too). The details themselves are not lost: code reads them from the note before masking, and proposes
  them as facts on the event with the note as their source (`contactDetails`). They are not added to the contacts
  allow-list.
- **What is stored:** each note's text in `proposals` (so a value's source can point back to it; a note from before M7 is also
  in `telegram_notes`, which no note is written to any more), the model's
  spans, the proposed fields and your confirmations; the poll cursor in `telegram_cursor`. A note with a bank detail is
  neither stored nor sent: the bot says so and drops it.
- **Who is answered:** only `TELEGRAM_OWNER_CHAT_ID`, in a private chat. Anything else is ignored without a reply,
  and is not stored or read.
- **Logs** carry counts and states only, never the text of a note. The bot token is in the URL of every Bot API call,
  so no error carries the URL.

## Mail as a producer (M9): facts from linked mail

- **What leaves the machine:** the redacted bodies of mail linked to an event still ahead (addresses, phones and
  emails masked, as triage sends them), once per message, to the model ladder, with the event's title, date and its
  speakers' names. Not sent: machine notices, Slack and monday.com relays, `noise` senders, your own mail, mail about
  events that have passed (except `mail report --include-past`, which you run by hand).
- **What is stored** (`mail_facts`, and the mail proposals in `proposals`): per fact, the value code parsed, the span
  and the sentence it came from (at most 400 characters, checked verbatim against the stored body, never a bank
  detail), the message id, its date and the sender's name and role as the contacts give them. Not the body, not the
  subject, not the sender's address. A decline is a state and a date on the fact: no text is stored again.
- **What is written to the record:** only what you tick, each value with the message and the sentence as its source.

## Bank details: where the check runs, and what it does not read

No bank detail is stored (src/privacy/bank-details.ts). Three checks, one detector:

- **Before every commit:** `.githooks/pre-commit` scans the staged tree, exactly what the commit would hold, and
  refuses the commit naming the file (never the value). Installed by `npm install` (`prepare` sets
  `core.hooksPath`); `git commit --no-verify` skips it, and nothing stops that.
- **In `npm run verify`:** every file in the working tree (tracked, or untracked and not ignored), and every blob
  reachable from any ref in git history. The list of accepted hits in history (`ACCEPTED_HISTORY` in
  `test/unit/no-bank-details.test.ts`) is empty: any hit fails.
- **At write time:** the event schema refuses a bank detail in any field; the Telegram intake drops a note carrying
  one.

**Gap: binary files are not read, in the working tree, the staged tree or history.** Images, PDFs, Word, Excel and
PowerPoint files, archives and lock files (`BINARY_PATH`) are skipped, and so is any blob containing a NUL byte. If a
PDF or a spreadsheet holding an IBAN is ever committed (a filled expense form with its wire-transfer block, say), no
check will see it. On 2026-12-16 the history held no such file. Filled forms and receipts belong under `private/`,
which git ignores. The one spreadsheet that is tracked is the blank expense form, and a test opens it and fails if
it holds a name, an amount or a filled cell (`test/unit/expense-produce.test.ts`).

The detector is a text scan: lower case, dashes or dots between groups, a value split over lines, or one built at run
time from parts are not matched (recorded as tests in test/unit/no-bank-details.test.ts).

## Embeddings (M3): local only, nothing sent to any provider

Every embedding, for every classification, is computed by a **local** Ollama model
(`EMBEDDING_MODEL`, default `nomic-embed-text`, at `OLLAMA_LOCAL_BASE_URL`). No text is sent to any
provider to be embedded, and there is no embedding API key. Ollama Cloud has no embeddings endpoint
anyway (checked 2026-11-15: `/v1/embeddings` and `/api/embeddings` 404, `/api/embed` 401, no embedding
models in `/api/tags`).

Because public and personal content then share one vector space, the policy is enforced at retrieval:
every search states its classification scope explicitly, the store applies it as a filter inside the
query (a pre-filter on `$vectorSearch`, part of the MongoDB filter on the brute-force arm), and
`search`/`suggestSpeakers` default to `public`. A public search cannot return a personal chunk even
when it is the best match (tested on both stores).

## Caveat: free-text notes

The brief's `notes` field is free text written by an organiser and is sent as-is. Do not paste
personal data (attendee lists, contact details) into it. It is the one field in M1 whose content the
system cannot control; it is fenced in the prompt and declared to be data, and the model's output is
validated by strict schemas, but the text itself still leaves the machine.
