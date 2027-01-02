# The record

## The event record (M5)

One structured place holding what an event is, filled once, which every later milestone reads from. It **replaces**
the Word file the organiser used to keep: `event brief` renders the record as that document, and everything
downstream (the activation form, the Luma listing, the posts, the closing form) will be produced from the record,
never edited in place. If an output is wrong, the record is corrected and the output produced again.

```
npm run event -- show <id>        # the whole record; first, the activation form's questions, in the form's order
npm run event -- brief <id>       # the record as the event document
npm run event -- missing <id>     # each output blocked (by what, whose work), ready (timing as guidance) or done;
                                  # nothing for a cancelled event, only what is owed after one that is over,
                                  # only what was done for a closed one
npm run event -- produced <id> --what activation_form [--on YYYY-MM-DD]   # records an output as done (a post: --url)
npm run event -- handover <id> --what announcement --file <text> [--image <file>]   # its text exists, not published
npm run event -- import --file <doc.docx> --title "..."   # an event is born as a document (or --event <id> to fill one)
npm run event -- set <id> --field <path> --value <v>
npm run event -- venue <id> --name ... --address ... --capacity ... [--source "..."]
npm run event -- intake --event <id> [--kind speaker|venue] < pasted.txt
npm run event -- suggest <id>     # values for empty fields from the mail linked to the event
npm run event -- photo --event <id> [--speaker <id>] --file <path> --source "sent on LinkedIn"
npm run event -- deck  --event <id> --speaker <id> --file <path>
npm run event -- run-of-show <id> [list | add | reorder | assign | remove]
npm run event -- outcome <id> --attendance n --went-well "..." --went-badly "..."
npm run event -- receipts <id> --dir <folder of receipt PDFs> --date-order dmy
npm run event -- expense <id> [list | form | produce [--check] | check --form <filled.xlsx> | accept | set ... | add ... | remove --at n]
```

**Never a form you fill in; always a proposal you confirm.** Every write shows the value beside the exact text it came
from and waits for a yes, field by field, at the terminal (also when the pasted text arrives on stdin). Without a
terminal every proposal is printed and nothing is written. There is no "yes to all". Receipts are the exception, by
design: they produce a finished draft you review as a table, not a questionnaire (below).

### Where each field comes from

Three source documents, named here so the next person can check a field against its origin. **A** is the MUG New
Event Activation Form (monday.com; only its first page was reachable, so the schema stays open to the rest). **B** is
the organiser's own event document. **C** is the non-employee expense report.

| Field                                                           | Source        | Notes                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| organiser name, email                                           | A, C          | config (`ORGANISER_NAME`, `ORGANISER_EMAIL`, default `IMAP_USER`; for C also `ORGANISER_PHONE`, `ORGANISER_POSTAL_ADDRESS`): the same every event                                                                                                                                     |
| `city`                                                          | A             | the event's own; empty, config `EVENT_CITY` is read in its place and not written here                                                                                                                                                                                                 |
| `date`                                                          | A, B          | the start instant; the document gives day and month, the year is chosen at import, never assumed                                                                                                                                                                                      |
| `closedAt`                                                      | the organiser | when you [closed](daily.md#closing-an-event) it; absent while it is open                                                                                                                                                                                                              |
| `startTime`, `endTime`                                          | B             | local time in `EVENT_TIME_ZONE`                                                                                                                                                                                                                                                       |
| `capacity`                                                      | A             | "expected size", **with its source** (a linked message and sentence, pasted text, or you)                                                                                                                                                                                             |
| `coHostOrganisationIds`                                         | A, B          | "a collaboration with another user group or company"; empty is "no"                                                                                                                                                                                                                   |
| `venueOrganisationId`                                           | A, B          | the venue's **name and address live on the organisation**, the one place they are kept                                                                                                                                                                                                |
| `venue.mode`                                                    | A             | a venue, `Virtual` or `TBC`                                                                                                                                                                                                                                                           |
| `venue.contactId`, `venue.arrivalTime`                          | mail (§5.2)   |                                                                                                                                                                                                                                                                                       |
| `listing.headline`, `description`, `outro`                      | B             | the outro is the free text after the details, confirmed line by line                                                                                                                                                                                                                  |
| `listing.foodProvided`, `free`                                  | B             | "Food & Drinks Provided", "Register now — it's FREE"                                                                                                                                                                                                                                  |
| `listing.registrationRestricted`, `registrationNotice`          | B             | the restriction, and its wording verbatim                                                                                                                                                                                                                                             |
| `listing.registrationUrl`, `speakerFormUrl`, `communityPageUrl` | B             |                                                                                                                                                                                                                                                                                       |
| `speakers[].speakerId`                                          | B             | the PERSON is the `speakers` document; their name and LinkedIn are read from there, never copied                                                                                                                                                                                      |
| `speakers[].affiliation`                                        | B             | the "Name – role at Company" line; per event, since roles change                                                                                                                                                                                                                      |
| `speakers[].language`, `title`, `abstract`, `durationMinutes`   | B             | per talk: one person gives different talks                                                                                                                                                                                                                                            |
| `speakers[].aboutTheAuthor`                                     | B             | the **published** bio, verbatim. Not `speaker.searchSummary` (see below)                                                                                                                                                                                                              |
| `speakers[].photo`, `deck`, `photos[]`                          | the organiser | files you supply; never fetched. A phone's HEIC is converted to JPEG, the original kept beside it                                                                                                                                                                                     |
| `runOfShow[]`                                                   | B             | ordered segments; `runBy` is a co-organiser **contact** (the person, so a later role change does not alter a past record), or `organiser: true` (you, resolved from `ORGANISER_NAME` / `ORGANISER_EMAIL`, never a contact; `--run-by-me`), free text only for someone not in contacts |
| `runOfShow[].presenter`                                         | B             | the host talk's presenter: a host presenter is not one of the event's speakers                                                                                                                                                                                                        |
| `outcome`                                                       | closing form  | filled after the event; absent before it is a normal state                                                                                                                                                                                                                            |
| `expenses[]`                                                    | C, receipts   | from an accepted receipts draft: merchant, amounts and discount lines exactly as printed (below)                                                                                                                                                                                      |

Whether a speaker is confirmed is their `perEvent` status for the event, never a flag on the record. LinkedIn has one
home, `speaker.handles.linkedin`. The speaker's own `searchSummary` (renamed from `bio` in M5) is the organiser's
summary used to find speakers; it is never published. `photoUrl` was removed: a photo is a file on the event, with its
source in your words, because where it came from decides whether it may be published.

### Importing the document

`import` reads the .docx **in code**, deterministically, and calls no model (a test holds it to that: nothing the import
reaches imports the LLM layer). It proposes every field it can fill, each a verbatim span of a line of the document,
and ends with **every line it could not place**: a line with nowhere to go is a field the schema lacks. A title the
document writes two ways is offered as a conflict and never resolved for you; a day with no year is offered with each
candidate year and its weekday.

### Models: exactly three places

`intake` (pasted text), `suggest` (mail already linked to the event, redacted as triage sees it) and `receipts` (the
receipt's text, with the customer block masked). Nowhere else (`test/unit/event-model-boundary.test.ts`). Each value a model returns must be a verbatim span
of its source: whitespace may differ, case may not, and a value that fails is refused. A field the source does not hold
comes back empty. No model ever supplies an email address.

### Hard rules

- **Bank details are never stored.** An IBAN (checked by its checksum) or a labelled SWIFT or account number is
  refused by the event schema, in any field, and a test fails if any tracked file holds one. The expense form's
  wire-transfer details are typed into the form when it is sent, and nowhere here.
- **Nothing is fetched from the web.** A photo or a deck is a file you give; a URL is refused.
- **Files live under `private/events/<eventId>/`**, checked by the same write guard as every other private file.

### A value without a source is visible

`capacity` carries where it came from: the linked message and the sentence that states it (`suggest`), the pasted span
(`intake`), or you (`venue --capacity`, with `--source` in your words). A number with none, such as one stored
before M5, shows as "NO SOURCE" in `show` and is listed by `missing`; `suggest` offers to replace it with a value the
mail states, and you confirm. The planner's expected-attendees estimate is labelled as such and never overwrites a
capacity with a better source.

### Expenses: copy, do not interpret

`receipts` reads each receipt PDF in a folder: its text layer (macOS PDFKit), or, for a photographed receipt with none,
OCR (macOS Vision), which is flagged because OCR misreads. A PDF that does not say it is an invoice or a receipt is a
flagged row and never sent to the model. The model points at text; code keeps only what is verbatim on the receipt.

**A finished draft, not a questionnaire.** `receipts` asks nothing. It derives every field and prints one table: each
line's date, merchant, description, category, amount, reimbursable yes/no, the receipt file, and the rule or printed
line that set the category, with flags marked (`!n`, listed under the table). The draft is kept at
`private/events/<id>/receipts/draft.json`; nothing reaches the record until `expense <id> accept`, which writes exactly
that draft (and refuses a receipt file that changed since). You correct what is wrong afterwards:
`expense set --at n --field date|merchant|description|category|amount|currency|no-receipt-reason --value "..."`,
`expense add ... --no-receipt-reason "..."`, `expense remove --at n`. Reimbursability is not the tool's business: every line it writes is reimbursable, a correction
leaves it as stored, and you set a line otherwise in the database directly. `expense list` also names the receipt files
kept for the event that no line points to, so they never pass for evidence.

- **Derived:** the date by `--date-order`; the category from printed words (`categoryOf`): a ride from its item names,
  a supermarket from the merchant, a restaurant from the merchant or its items. "Other Expenses" is never derived.
  The description is the one field the model writes, from the item names only (no merchant, customer or amounts), in
  the form's style: "snacks, soft drinks and beer", "pizzas", "taxi". The item names serve the description only.
- **Descriptions are stable.** A description is pinned to the receipt file's bytes (sha256) the first time it is
  written, in `private/events/<id>/receipts/descriptions.json`: reading the same receipt again gives the same words,
  whatever the model would say today. A receipt already in the record keeps the recorded description; a new draft never
  rewrites it. **At most eight words**, enforced: a longer answer fails validation and is retried, and a model that
  cannot keep to it gives no description (flagged), never a long one.
- **One receipt, one line, the printed total.** A receipt is never split, and nothing is recomputed from the item
  lines: no sums, no discounts, no VAT. The only sums are the form's own two totals, reimbursable and not, computed
  from the lines.
- **Flagged, never asked:** a receipt that cannot be read; a category no printed word determines; a date
  `--date-order` cannot resolve; a receipt already in the record.

- **The merchant is the fiscal name as printed** (the "S.A." or "Lda" on the receipt), **except a ride, by rule**
  (`formMerchant`): a ride invoice is issued in the driver's company name, which changes with every ride, so a travel
  receipt that prints a ride platform's name (Bolt, Uber, FREE NOW, Cabify) shows the platform on the form, and the
  printed legal name is kept on the line as the receipt's own value (`receipt.merchant`). Never retyped.
- **Discount lines are copied, never applied**, whatever their size. Nobody reasons about what a discount "really"
  covers.
- **Dates are parsed by an explicit order** (`--date-order dmy`; `YYYY-MM-DD` needs none), never by guessing which
  number is the day. They are stored ISO; the form's MM/DD/YY exists only in
  `expense form` and `expense produce`.
- **Totals are computed** (reimbursable, non-reimbursable, per category); there is no field to type one into.
- The form's rules are quoted in the code, typo included: travel "Limited to taxi, train or bus" (anything else is
  flagged) and other expenses "Must have been preaproved via the Event Activation Form" (a warning). Neither decides
  reimbursability.

#### What the expense report guarantees today

Four rules, all of them refusals. Their one place is `src/events/expense-guards.ts`: `expense form` and `expense produce`
both ask there.

| Rule                                                              | Holds today                                                                              |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Every row has its receipt, or a recorded reason why there is none | **yes**: `form` and `produce` are refused otherwise                                      |
| Every receipt has a row                                           | **yes**: a file in the event's receipts folder with no row refuses both                  |
| The merged PDF's pages are in the order of the rows               | **yes**: `produce` compares the finished PDF with the receipts, page by page             |
| The rows sum to the stated total                                  | **yes**: `form` refuses mixed currencies; `produce` reads its own file back and compares |

What refuses is that something is wrong, never that something is flagged: a line with a rule flag is produced, with the
flag shown. Inbox receipts, cancelled or never given an event, are listed by `expense list` and refuse nothing. A receipt
with no row that is only a copy is moved out of the folder by you; nothing here deletes it.

"Its receipt" is the file, in the event's own folder: a line that names a file no longer there is refused too. Cash and
lost receipts are real, so a line can say why it has none: `expense add` needs `--no-receipt-reason "paid cash, no receipt
issued"`, and `expense set --field no-receipt-reason` puts one on a line already there. The reason is shown wherever the
line is: `expense list` and `form`, `event show`, the page. A line stored earlier with neither is still read and listed,
marked `NO RECEIPT, and no reason recorded`, and `event missing` holds the report as blocked until it is put right.

#### The two files that close an event

`expense <id> produce` fills in the blank form and puts the receipts in one PDF; `--check` does all of it in memory and
writes nothing. Either every check holds and both files exist, or neither does.

- **The form is filled in, never generated.** The data cells of `reports/Non-Employee Expense Report - TEMPLATE.xlsx` are
  written; its formulas stay, with their results brought up to date for a viewer that does not recompute; every other part
  is copied as it is. Another version of the form, or one already filled in, is refused. So are more than twelve lines:
  the sums and the layout are the form's, and no row is inserted.
- **Rows are in receipt date order**, and the PDF's pages in the order of the rows. Every page of a receipt is kept (a ride
  invoice has its QR code on a second one), so a row's page is not its number: the description says it, "taxi (p. 3-4)".
  A line with no receipt has no page, and its description says why.
- **A line that is not reimbursable refuses it.** The form's REIMBURSABLE AMT. adds up every row, so it would claim it.
- **The name, email, phone, address and signature** are yours, from `.env` and `private/signature.png`
  ([setup](setup.md#your-part-of-the-expense-report)), never from the record. A missing name, email, phone or address is
  left out and named. With no signature there is no report.
- **Every total is recalculated by another program before the file exists.** Beside each formula the file keeps a result,
  which a preview shows and Excel replaces with its own. LibreOffice recalculates the finished form, headless, from a copy
  whose results are made wrong on purpose, so it cannot repeat what the file says; any difference refuses the report, and
  so does having no LibreOffice (`DECK_SOFFICE`). The copy is in a temporary folder of yours for those seconds, and removed.
- The PDF is made with macOS PDFKit, as receipts are read. No model is used and nothing leaves the machine.

**Decisions (2026-12-31): two things are written in "Expense Description" that are not the description.** The form has no
column for either, and someone who approves the form reads this one. A change to the column is a change to what they
approve, so it is made here first. Nothing else is ever added to it (`formDescription`, `src/events/expense-form.ts`).

1. **The page of the receipt in the merged PDF**, on every row that has one. A page where the receipt has one, a range where
   it has more: `pizzas (p. 2)`, `taxi (p. 3-4)`. The rule asked for was "row N is page N"; a receipt of two pages makes that
   impossible, and dropping the second would drop its QR code and ATCUD.
2. **Why there is no receipt**, on a row without one, in the words recorded with the line:
   `taxi (no receipt: paid cash, no receipt issued)`. An unexplained missing receipt gets the row rejected.

The record keeps the description alone. `expense check --form` takes both off before it compares.

The [daily run](daily.md#the-expense-report) makes it the same way, without being asked. It then waits, as
[produced](outputs.md#the-expense-report), until you have attached it.

**What the checks do not see.** They compare the rows with the receipts kept and with the totals. They cannot know of a
receipt nobody sent, nor that an amount was misread from a photo: that row has a flag, and a flag refuses nothing.

`expense check --form <filled.xlsx>` reads a filled form in code and reports where it differs from what the receipts
say: the record, and the draft not yet accepted (a receipt in both counts once, as the record's). It changes nothing.
It reports a merchant spelled differently; a date cell that holds another day, in every row, in "EXPENSE DATES"
From/To and beside the signature, saying when day and month are exchanged (04/11 typed into the MM/DD/YY column is
11 April); one form row the record holds as two lines; a description, a column or a currency that differs; the form's
NON-REIMBURSABLE and REIMBURSABLE AMT. against the totals computed from the receipts; the template's sample rows
(TELEPIZZA 300 and BOLT 20, dated 1 January), which are reported and never imported; and a filled row whose
description is one of the template's sample PHRASES, word for word ("TAXI TO THE VENUE"); a single common word such as
"PIZZAS" is anyone's wording and is not flagged. The old
expense template, with its wire-transfer block, is not used.

### Known limit: a text changed after the handover

The record keeps the text of a post as it was handed over. If you change a word in LinkedIn's own box before you publish,
the record still has the earlier text, beside the right URL. Nothing detects it, on purpose: the published post is the
one that counts. The facts are not affected, as no fact is ever read from a post.

## The provenance ledger (M7)

- **Every write declares its source, or is refused.** The events, organisations and (M8) speakers repositories record each changed
  value in `record_changes` with what it came from. A command you run records itself as typed (the command line);
  the importer records the document's paragraph and line; a note records the words of it each value came from.
  Nothing written before M7 is given a source after the fact.

## A note can say something is no longer so (M8)

"Lisbon JUG is not co-hosting February any more", "the venue is no longer NORVELA", "Basil dropped out": the bot
proposes the removal, shows everything that goes with it, and writes nothing until Write. Spec:
`specs/M8-retractions.md`.

- **The model says what, code says whether.** The note's reading reports retractions in their own list
  (`no_longer`: the field, the name, the words that say so), never as a field to add. The words must hold a word from
  a closed list (not, no longer, any more, dropped out, pulled out, withdrew, cancelled, fell through, is off, won't,
  can't make it, isn't, aren't, out of), or it is not taken, and the bot says so.
- **Only what THIS event holds**: a co-host or the venue by name or alias, a speaker by full name or a first name only
  one of them has (two Jeffs: asked). A retraction never creates an organisation or a speaker; naming something the
  event does not hold is said, and nothing is proposed.
- **What goes with it is shown first.** A co-host leaves the list (the organisation stays). A venue's link goes with
  its contact and arrival time; physical becomes TBC; its capacity is offered as its own item, saying where it came
  from. A speaker is declined for the event through the pipeline's own table (refused from `slides_received` or
  `thanked`); their talk, documents and files stay, they are left out of the brief, listing, posts, run of show and
  deck, and readiness skips them. An output
  already marked produced gets a warning. Each notes line naming it is offered whole, never edited.
- A value held for a negation (`[Added] [No longer] [Neither]`) answered **No longer** is the same retraction; a single
  value (a date, a capacity) is not removed by a note, and the answer names the command that does
  (`npm run event -- set <id> --field capacity --clear`). A co-host list **Replaces** shows each co-host that goes as
  its own line.
- **Nothing deleted.** Every removed value goes into the ledger with its `before` and the words that removed it; the
  page shows "removed 16 Dec by a note: "…" (was: …)" instead of a bare "(empty)". **Speakers are in the ledger now**:
  every write to a speaker declares its source (the Speakers agent, the inbox linker, a typed command, a note, a seed)
  or is refused.

## Bank details: a hard rule, checked in code

No bank detail (an IBAN that passes its checksum, or a labelled SWIFT, BIC, sort code, routing or account number) is
stored: the event schema refuses one in any field, the Telegram intake drops a note carrying one, and
`test/unit/no-bank-details.test.ts` fails if any file in the working tree (tracked, or untracked and not ignored) or
any blob anywhere in git history holds one. A hit already in pushed history that you decided not to rewrite is listed
in that test by blob id, with the decision (none today). The scan is a
text scan: it does not see lower case, other separators, a value split over lines or one built at run time from parts,
and the test says so.
