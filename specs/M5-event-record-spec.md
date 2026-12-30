# M5 — The event record (spec for Claude Code)

Project: **mug-agents**. Milestone: **M5**.
Depends on M0–M4d merged.

---

## 1. Goal

Today I keep an event in a Word file and copy out of it by hand into the activation
form, the Luma description, each speaker's post, the run of show, the closing form
and the expense report. The file is the real system; everything else is
transcription.

This milestone makes that file a record: one structured place holding what an event
is, filled once, which every later milestone reads from.

**M5 produces no documents.** The activation form, Luma, posts, the MC script and
the closing form are M6 onwards. If the record is wrong, each of those is wrong in
its own way, so the record comes first and alone.

## 1a. The record is the source of truth, and the Word file retires

This is the point of the milestone, not a detail of it.

The record **replaces** my document. It does not sit beside it. Two places holding
the same facts drift apart, and this project has already paid for that lesson three
times — the export registry against the files on disk, the frozen sender snapshot
against the contacts, the stored bodies against the triage computed from them.
Every one was two copies of a fact that had to agree and did not.

Two consequences, both required here:

**I must lose nothing by giving the document up.** `event brief <id>` renders the
record as the document I am used to: the listing description, the speaker blocks
with language, title, abstract, bio, LinkedIn and duration, the event details, and
the run of show. If that output is not something I would send to a co-organiser as
it stands, the record is not yet a replacement.

**Everything downstream is generated, never edited in place.** The activation form,
the Luma description, the posts and the closing form are projections of the record.
If one of them is wrong, the record is corrected and it is produced again. Nothing
is fixed only in the output, because that is how the second source of truth gets
born.

## 2. The schema comes from real documents, not from me

Three sources, all supplied. Do not invent fields; do not drop fields because they
seem redundant.

**A. The MUG New Event Activation Form** (forms.monday.com). Visible fields:
organiser full name, organiser email, city of the event, event date, expected size
("dictated by your venue's capacity"), whether this is a collaboration with another
user group or company, and venue details — name and address, or `Virtual`, or `TBC`.

Later pages of that form were not reachable when this spec was written. Build what
is listed, and leave the schema open to the rest: when I can see those pages I will
send them and we add the fields.

**B. My own event document**, which is what I actually fill in. It holds:

- a description paragraph for the listing
- the confirmed speakers, as a list with their talk titles
- event details: date, start and end time, venue name and full address
- whether food and drinks are provided
- the registration restriction ("only registered people will be allowed to enter")
- the registration link, the MUG LinkedIn page, and the speaker-application form
- per speaker: **name, language, title, abstract, about the author, LinkedIn,
  duration**
- the **run of show**: an ordered list of segments — opening, the host's own
  presentation, each speaker, the quiz announcement, the quiz, the close — each
  with the person who runs it

**C. The non-employee expense report.** Per line: expense date, merchant,
description, one of three categories (travel costs, event food and beverages, other
expenses), currency and amount. Its rules matter and belong in code, not in my
memory:

- travel is limited to taxi, train or bus
- "other expenses" must have been pre-approved via the Activation Form

The report also carries a reimbursable and a non-reimbursable total, and the
organiser's constant details (name, email, phone, postal address, country,
department). Those are **config, not per event** — they are the same every time.

## 3. Structure

```
event
  title, aliases[], externalIds[]        (M4d, already there)
  date, startTime, endTime, city
  phase
  venue { name, address, capacity, hostOrganisation, contactId? }
    capacity carries its source: { value, source? }. A value with no source is shown as
    "no source" by show and missing, never silently authoritative. (Amended, see §11.)
  collaboration { kind: none|user_group|company, name? }
  listing { description, foodProvided, registrationRestricted,
            registrationUrl, speakerFormUrl, communityPageUrl }
  speakers[]  { speakerId, name, language, title, abstract, bio,
                linkedin, durationMinutes, confirmed,
                photo? { path, addedAt, source },
                deck?  { path, addedAt } }
  runOfShow[] { order, kind: opening|host_talk|speaker|quiz_announce|quiz|closing,
                speakerId?, runBy, notes? }
    runBy: a contact (the person, not the role), or the organiser, resolved from
    config, never a contact of their own. (Amended, see §11.)
  outcome?    { attendance, wentWell, wentBadly }      filled after the event
  expenses[]  { date, merchant, description,
                category: travel|food_beverage|other,
                currency, amount, reimbursable, note? }
```

`outcome` and `expenses` stay empty until after the event; that is a normal state,
not an incomplete record.

Keep the speaker's talk details **on the event**, not on the speaker. One person
gives different talks at different events, and the existing `speakers` collection
holds the person.

## 4. Expense rules, in code

On adding an expense line:

- category `travel` with a description that is not taxi, train or bus → flagged,
  not refused: I may still want it recorded as non-reimbursable
- category `other` → warn that it must have been pre-approved via the Activation
  Form

Totals are computed, never typed: reimbursable, non-reimbursable, and the sum per
category.

**Reimbursability is not the tool's business** (amended, §11). Nothing is derived from
item names or descriptions: one receipt is one line, its amount the printed total, and
every line the tool writes is reimbursable. I set a line otherwise in the database
directly. Dates are parsed with an explicit format, stored ISO, and rendered MM/DD/YY
only when the form is produced.

These are rules from the form itself. Put them in one module with the form's own
wording quoted in a comment, so the next person can see where each came from.

## 5. Intake — how the record gets filled

This section decides whether the whole thing lives. If filling the record is more
work than my Word file, I will keep the Word file.

**The principle: never a form I fill in. Always a proposal I confirm.** The system
shows what it found and the exact text it found it in; I say yes or no. That
pattern has already worked three times in this project — candidate speaker
addresses, extracted tasks, golden labels — and it is the only one that has.

Three channels.

### 5.1 Paste

Anything that reaches me as text: a speaker's LinkedIn message with their title,
abstract, bio and duration; a venue's email with an address and a capacity.

```
npm run event -- intake --event <id> [--kind speaker|venue] [--speaker <id>]
```

Reads from stdin or a file. Extracts the fields for that kind and prints each one
**beside the span of the pasted text it came from**. Writes nothing until I
confirm. `--kind` may be inferred, but say which was chosen and let me override it.

Rules, all of them already established here:

- **Every extracted value is a verbatim span of the pasted text**, the same
  substring check the triage `mentions` uses. A bio the model tidied up is a
  fabrication. A field not present in the text comes back empty, and empty is fine.
- A LinkedIn URL that does not appear in the text is never produced.
- The model never supplies an email address, by any path.
- If the speaker is not in `speakers`, the intake proposes creating the person from
  their name and LinkedIn, and I confirm that separately.

### 5.1a Import my existing document

I have a complete document for the November event. Importing it is both the
migration path and the best test this schema will get.

```
npm run event -- import --event <id> --file <path.docx>
```

Reads the document, proposes every field it can fill, each beside the text it came
from, under §5.1's rules — verbatim spans, nothing invented, empty where absent. I
confirm field by field.

**Then it must list every piece of the document it could not place.** That list is
the real output of this command. A document section with nowhere to go means the
schema is missing a field, and I would rather see that now than when the closing
form asks for it.

Run it against my November document before you consider §9.3 answered.

### 5.2 From the mail the system already holds

The venue's address and capacity, the agreed date, the arrival time — these are
already in my admitted threads, and after M4d those threads are linked to the
event.

So propose them. For an event with linked mail, `event suggest <id>` reads the
linked messages and offers values for the empty fields, each with the message it
came from and the sentence that says it. I confirm or reject per field. No field is
ever written without that.

This calls a model on linked mail only, never on the archive.

The venue's **address** is not proposed from mail: it comes from the venue organisation
record, the one place it is kept. (Amended, §11: the requirement was wrong, and the
February mail does not contain it.)

### 5.3 What only I know

The run of show, who runs which segment, what went well and badly. Typed, through
§6's commands. There is no source to propose from and no point pretending there is.

### 5.4 Receipts, after the event

Receipts are PDFs in a folder. (Amended, §11: HEIC belongs to §5.5. A PDF with no text
layer, a photographed receipt, is read by OCR, and every value from it is checked by me
against the file, since OCR misreads.)

```
npm run event -- receipts <id> --dir <path>
```

~~For each file: propose merchant, date, amount and currency, with the receipt shown
or named beside the proposal, and apply §4's rules. I confirm each one.~~ Amended (§11):
**a finished draft, not a questionnaire.** The tool derives everything it can and
presents the result as one table; I review the result and correct what is wrong with
`expense set|add|remove`. Nothing is asked:

- _Derived:_ the date, by the `--date-order` given; merchant, amounts, discounts and
  line items exactly as printed; the category from the merchant and the item names
  (a taxi or ride invoice is Travel Costs, a supermarket or restaurant is Event Food &
  Beverages; Other Expenses is never derived); the description, proposed by the model
  from the receipt's item names in the style of the form ("snacks, soft drinks and
  beer", "pizzas", "taxi"). The item names serve the description only. Amended
  (§11): the description is stable. It is pinned to the receipt file's bytes when first
  written, so re-reading the same receipt gives the same words; an accepted line's
  description is never rewritten by regenerating the draft; and the tool's own limit of
  eight words is enforced, not reported.
- ~~_Checked:_ the lines must sum to the printed total, as printed, less the discount
  lines, or (on an invoice whose lines exclude VAT) plus the printed VAT. If not, it is
  reported.~~ Amended (§11): **the printed total is the amount**, per receipt, and
  nothing is recomputed from item lines. The only sums are the form's own reimbursable
  and non-reimbursable totals. One receipt is one line; a receipt is never split.
- _Merchant on the form:_ the fiscal name as printed, except a ride: a ride invoice is
  issued in the driver's company name, which varies per ride, so by rule the form shows
  the platform ("Bolt") and the printed legal name is stored on the line as the
  receipt's own value. The same for any future ride platform. Never retyped.
- _Flagged on the row, never a blocking prompt:_ a receipt that cannot be read; a
  category no printed word determines;
  ~~a total that does not reconcile;~~ a date `--date-order` cannot resolve.
- _Output:_ one table, every line with its date, merchant, description, category,
  amount, reimbursable yes/no, the receipt file it came from, and the rule or printed
  line that set the category; flagged items marked.
- _Nothing is written_ until I say so: the draft is kept under `private/`, and
  `expense <id> accept` writes exactly it. The receipt files are kept then, so the
  closing milestone can assemble them into the single PDF the form requires.

A file that cannot be read is a flagged row in the table, never skipped.

**Copy, do not interpret** (amended, §11). Merchant names, amounts and discount lines
are stored exactly as printed: the merchant is the fiscal name on the receipt
(the restaurant's registered name; for a ride, the operator company on the invoice),
never a brand or a friendlier spelling. (Amended, §11: on the form a ride shows its
platform, "Bolt", by rule; the operator company stays stored as printed.) Any friendlier rendering happens when the form is produced, never in storage.
A discount line is copied whatever its size; nobody reasons about what it "really"
covers. The only decision is the category, from printed words. Template placeholder rows
(TELEPIZZA 300 and BOLT 20, dated 1 January) are detected and reported, never imported,
and a filled row whose description is one of the template's sample phrases (more than
one word, e.g. "TAXI TO THE VENUE") is reported the same way; a single common word is
not.

### 5.5 Speaker photos

I collect these myself — a speaker sends one on LinkedIn, or I take it from their
profile. Three later milestones need them at once: the Luma listing, the posts and
the slide deck.

```
npm run event -- photo --event <id> --speaker <id> --file <path> --source "..."
```

Stores the file beside the event's other material and records `path`, `addedAt` and
`source`. Refuses a file that is not an image.

**HEIC is read, not merely reported** (amended, §11): event and speaker photos are what
I shoot with a phone. A HEIC photo is converted to JPEG for the listing, the posts and
the deck, and the original is kept beside it. The same command stores an event photo
when no `--speaker` is given.

`source` is free text in my own words — "sent on LinkedIn", "from their profile".
Where a photo came from decides whether I may publish it, and I am the only one who
knows.

**Nothing is fetched from the web, ever, and no photo is downloaded from a LinkedIn
URL.** I supply the file.

### 5.6 Speaker decks

A speaker's slides arrive as a file, usually late. They are stored the same way:

```
npm run event -- deck --event <id> --speaker <id> --file <path>
```

Two later milestones need them. The speaker posts use a screenshot of one slide,
and the event's own deck reuses the talk's title slide. Storing the file here is
all M5 does with it — extracting an image from it belongs to the milestone that
needs the image, not to the record.

A deck never blocks anything and is never late: `missing` lists it as still to come
for the event deck and the speaker posts, whatever the date. (Amended, see §11.)

### 5.7 What the posts will need, and why it lives here

I plan the speaker posts across the two weeks before the event, one per speaker,
evenly spaced. Each one is a screenshot from that speaker's slides, a description
of the talk, and a line about why it is worth coming for.

I write and schedule those myself. But the **material** for them — title, abstract,
photo, deck — is exactly §3's per-speaker fields, and the **schedule** is derivable
from the event date and the speaker list.

So M5 holds the material, and a later milestone derives the schedule as dated tasks
("post about Perpetua Quill today"). Neither writes a post. Do not build either of
those here; the point of this section is that the record is designed knowing they
are coming, so nothing has to be collected twice.

## 6. CLI

```
npm run event -- show <id>                  # the whole record, readable
npm run event -- brief <id>                 # §1a, rendered as the document I used to keep
npm run event -- import --event <id> --file <path.docx>   # §5.1a
npm run event -- set <id> --field <path> --value <v>
npm run event -- venue <id> --name ... --address ... --capacity ...
npm run event -- intake --event <id>        # §5.1, paste
npm run event -- suggest <id>               # §5.2, from linked mail
npm run event -- receipts <id> --dir <path> # §5.4
npm run event -- photo --event <id> --speaker <id> --file ... --source "..."
npm run event -- deck  --event <id> --speaker <id> --file ...
npm run event -- run-of-show <id>           # list, add, reorder, assign who runs it
npm run event -- outcome <id> --attendance n --went-well "..." --went-badly "..."
npm run event -- expense <id> --date ... --merchant ... --amount ... --category ...
npm run event -- missing <id>               # each output: blocked, ready or done
npm run event -- produced <id> --what <output> [--speaker <id>] [--on YYYY-MM-DD]
```

`missing` is the one I will use most. A form or a post is produced when its
preconditions are met, not on a calendar date. For each output it reports one state:

- **blocked**: what must exist first, each with whose work it is (mine, the tool's, or
  the event day's);
- **ready**: it can be produced now, with what is still to fill in while producing it;
- **done**: I recorded it as produced (`produced`).

Which outputs are asked about depends on the event itself (amended 2026-12-29). A
**cancelled** event has none: `missing` says it is cancelled and the page's column is
empty. An event that is **over** (phase `done`, or its day has passed) owes only the
closing form and the expense report; an earlier output is listed only if it was recorded
as produced.

Preconditions:

| Output                         | Preconditions                                                                    |
| ------------------------------ | -------------------------------------------------------------------------------- |
| Activation form                | a date, a venue (an organisation, or Virtual), at least one confirmed speaker    |
| Listing (Luma)                 | the same three                                                                   |
| Speaker post (one per speaker) | the speaker confirmed, with an abstract and a photo                              |
| Event deck                     | one part per slide, each blocked on its own data (amended by M12, `M12-deck.md`) |
| Run of show / MC script        | a run of show                                                                    |
| Closing form                   | the event has happened, and its outcome                                          |
| Expense report                 | the event has happened, and its receipts on the record                           |

Blocked and ready outputs both carry the guidance date, as a position, not an
instruction: "The form suggests 8 weeks before the event — that is 29 December, 13
days away." Once it has passed: "— that was 29 December; you are 6 weeks out." Speaker
posts: "Planned from 9 February, 2 weeks before." Never "due", "late" or "overdue".

A lead time is guidance, never a gate. Nothing is refused, flagged as late or blocked
on a date; a date that has passed changes the wording of the timing, never the state.
Free text in the notes is never read as a venue.

## 7. Tests

- The expense rules, one test per rule, with the form's wording in the test name.
- Totals are computed and cannot be set directly.
- Speaker intake: every field is a verbatim span; a bio with one word changed
  fails; an invented LinkedIn URL fails; a missing field comes back empty rather
  than guessed.
- `missing` reports each output's state from its preconditions; a speaker with no
  photo blocks that speaker's post and is to fill in for the listing and the deck;
  nothing it prints says late, overdue or due, whatever the date.
- `photo` refuses a non-image file, and nothing in the photo path performs a
  network fetch — assert it.
- The record round-trips through the repository unchanged, including an empty
  `outcome` and `expenses`.
- No model is called anywhere except speaker intake, suggest and receipts; intake and
  suggest sit behind per-field confirmation, receipts behind the draft that is written
  only on `accept`. `import` is deterministic and calls none. (Amended, §11.)

## 8. Acceptance criteria

- [ ] `npm run verify` clean
- [ ] I can fill the February event from my own document, with no field I have to
      keep elsewhere
- [ ] `import` fills the November event from my real document, and lists every part
      of it that had nowhere to go
- [ ] `event brief` of the November event is something I would send a co-organiser
      as it stands — if it is not, the record has not replaced the document
- [ ] `event show` prints everything the activation form asks for, in the form's
      own order, so I can transcribe it today while M6 does not exist
- [ ] `intake` extracts a real speaker message from my document correctly, and
      refuses a fabricated bio
- [x] ~~`suggest` proposes at least the venue address from linked February mail, with
      the message and sentence it came from~~ — struck (§11): it cannot be met and the
      requirement was wrong; the address comes from the venue organisation record
- [ ] `receipts` reads the receipts behind my real expense file and proposes lines
      matching it
- [ ] `missing` tells me, per output, what blocks it and whose work that is, or that it
      is ready (with the timing as guidance), or done
- [ ] Expense totals match a line-by-line reading of the real expense file
- [ ] README: where each field came from, naming the three source documents

## 9. Before writing code — report first, change nothing

1. What the three existing event records hold, and what it would take to migrate
   them to this shape without losing the M4d aliases.
2. Whether `speakers` already holds anything that duplicates §3's per-event talk
   fields, and what you would do about the overlap.
3. Read my attached event document and the expense file, and list every field you
   find in them that is **not** in §3. I would rather add a field now than discover
   it when the closing form asks for it.

## 10. Deliverable

Branch or main, small commits. PR description: the field list with its source
document for each, what the intake extracted from a real message and what it
refused, and anything in the three source documents you could not fit into the
schema.

## 11. Amendments after the first build

Decided by the organiser after the §9 report and the first build.

- **Acceptance criteria that depend on mail.** An acceptance criterion that depends on
  what mail contains is checked against the stored mail before it is written into the
  spec. The struck §5.2 line (venue address from February mail) was written without
  that check, and the February mail does not hold the address.
- **Capacity carries its source** like every other proposed field: the linked message
  and sentence, the pasted text, or the organiser. February's capacity is 50, from the
  venue's mail; the 60 the record held had no source at all.
- **Receipts:** fiscal merchant names verbatim; copy, do not interpret; category by item
  name, mechanically (§5.4). Bolt rides are invoiced by the driver's operator company,
  so each ride's merchant is the company printed on its own invoice. (Later amended:
  the form shows the platform, by rule; the company is stored on the line.)
- **HEIC** moved from receipts to photos (§5.5). Receipts are PDFs.
- **The old expense template** (Travel - Air, Train, Taxi, … with a wire-transfer
  block) is dropped. The current form carries no bank details; the guard stays.
- **Receipts produce a finished draft, not a questionnaire** (§5.4). Confirming the
  date, the total and the printed lines, then choosing the category and writing the
  description, put the work on the organiser and left the tool doing OCR. The tool
  now derives every field, checks that the lines reconcile, flags what it cannot
  derive, and prints one table; nothing is written until `expense accept`, and
  corrections are `expense set|add|remove`.
- **The printed total is the amount; rides show their platform** (§5.4). The discount
  and VAT arithmetic is dropped: nothing is recomputed from item lines. A ride's form
  merchant is the platform ("Bolt"), by rule; the driver's company stays on the line as
  printed. `expense check` compares a filed form with the record and the pending draft,
  including its From/To dates, the signature date and its two totals.
- **No reimbursability logic in the tool** (§4, §5.4). One line per receipt at its
  printed total; nothing about reimbursability is derived from item names. The organiser
  handles it in the database directly. The model reads item names for the description
  only.
- **Descriptions are stable and short** (§5.4). Pinned per receipt file; an accepted
  description is never rewritten; at most eight words, enforced. Receipt files that no
  line points to are named by `expense list`.
- **The organiser is config, not a contact** (§3). A run-of-show segment can name the
  organiser, resolved from ORGANISER_NAME / ORGANISER_EMAIL: one record of the owner, not
  two. A former co-organiser is a contact with the `ex_coorganiser` role; a partner
  group's organiser is a contact linked to that organisation, with no MUG role.
- **Preconditions, not dates** (§5.6, §6). Each output (activation form, listing,
  speaker posts, event deck, MC script, closing form, expense report) is blocked,
  ready or done by its preconditions. Lead times are guidance printed beside a ready
  output: the activation form suggests 8 weeks; the posts are planned across the last 2. Nothing is refused or called late; the deck no longer waits for two weeks out.
  Done is the organiser's record (`event produced`), never inferred from a date.
- **Models** are allowed in exactly three places: speaker intake, suggest and receipts.
