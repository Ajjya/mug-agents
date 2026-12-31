# M6 — Telegram intake (scope, as built)

## Goal

I write a note in English from my phone after agreeing something with a venue, a speaker or a partner: free text,
one message, no format. The bot works out which event it belongs to (or offers to create one), extracts the facts in
it, shows each one beside the part of my sentence it came from, and writes only what I confirm with buttons.

## Constraints

- Long polling (`getUpdates`), no webhook, no hosting, no public address. It runs on my Mac. Telegram holds updates
  for 24 hours, so I can write while the Mac is off and the bot catches up. After a gap longer than that, it tells me
  notes may be lost.
- Only my chat id (`TELEGRAM_OWNER_CHAT_ID`), in a private chat. Everything else is ignored silently: not answered,
  not stored, not read.
- The token is in `.env` (`TELEGRAM_BOT_TOKEN`), never logged, never in an error.
- My notes supply **facts**, never published prose. An abstract or a bio comes from the speaker's own words through
  `event intake`. A talk's title is a fact and is taken from a note (changed 31 December 2026; until then it was refused
  with the rest), with my button like any other.

## The verbatim rule applies to the SOURCE SPAN, not to the stored value

Every proposed field carries the span of my note it came from. **That span is what is checked**: it must be found in
my note exactly as written (whitespace aside), or the field is dropped. **The stored value is derived from the span
in code** and shown beside it: "23 Feb" becomes 2027-02-23, "50 people" becomes 50, "6.30pm" becomes 18:30.

The value is not required to be a substring of the note, and that is not a loosening of the rule: the rule was never
on the value. Do not loosen the span check to "close enough", and do not let a value be stored without its span.
Code never guesses: a day/month in numbers that reads two ways ("03/04"), a bare hour from 1 to 11 ("6:30"), a range of
people or of minutes ("40-50"), and a day that does not say which one ("next Tuesday", "the 23rd") are asked. A weekday
that does not match the date is refused, with the reason shown.

**Strict about writing, generous about reading** (30 Dec, `src/intake/note/clock.ts`). A time is read as it is typed:
"18:00", "18-00", "18.00", "18h", "18h00", "1800", "18", "6pm", "6 pm". A bare number is a time only when the words beside
it say so ("at", "starts", "from", "until"). "18-20" is a range, 18:00 to 20:00; "start at 18-20" is 18:20; where the note
leaves it open ("starts on Tuesday, 18-20"), and for "6:30", the bot asks. Something found and not taken is said to be so,
never "nothing in this note".

Dates ("23Feb", "23 de fevereiro", "tomorrow"), capacities ("1,000", "fifty"), talk lengths ("1h30", "half an hour") and
amounts typed in the expense command ("12€") are read the same way. A receipt's own print, and a range of people in
someone else's mail, are not: those stay strict.

"Tomorrow", "in two weeks" and "this Tuesday" count from the day the note was SENT (Telegram's own time, in the event time
zone), however late it is read. "20+10 min" is asked: the talk alone, or with its questions. The record keeps one length, so
the question time is not stored on its own. A capacity over 200 ("1,000", "500") is asked, as more likely a slip than a
fact, unless the venue is stored as holding that many.

Every format is a case in `evals/notes/cases.json`, and every kind of note one in `evals/notes/whole.json`: `npm run eval:notes` gives the number, and `npm test` runs the same cases.

## Emails and phone numbers: privacy AND the field

They are found in code (`findContactDetails`) in the note as written, **before** the model sees anything, stored on
the event as facts with my note as the source (`contactDetails`), and the model is sent the masked text. Masking never
swallows a date (2027-02-23 is not a phone number). They are not added to the contacts allow-list: that stays a
separate, deliberate step.

## Flow

1. A note arrives from my chat. A note with a bank detail is refused: not stored, not sent to the model.
2. The note is stored (`telegram_notes`, one per update) and read by the model through speaker intake
   (`extractNote`): models stay in the three allowed places.
3. Which event, in code: an alias or the title in the note; the note's date being the event's day; a name the event
   knows (its venue, a co-host, a speaker) in the note; a name from the note in the event's own notes. One event with
   the most reasons is proposed against, with the reasons shown. A tie, or nothing, gives buttons: the candidates (or
   upcoming events), **New event**, **Cancel**.
4. **New event:** the bot asks for the title as a reply. The title is **published** (the Luma event name and the
   brief's heading), so it is never taken from the note; I type it.
5. The proposal: each field numbered, ☐ or ✓, beside "from your words: …", with "replaces: …" when the record already
   holds something else. Fields already on the record are listed as such, not proposed. **Other event** re-proposes
   against another event without a second model call.
6. **Write** writes only the confirmed fields, through EventAdmin and the repositories, and replies with what was
   written. A proposal made against one version of the event is not written over a later one: I send the note again.
   A note's buttons work for 24 hours.

## Organisation aliases

The same problem as an event's aliases, the same solution: `organisation.aliases`, under `identifierConflicts` (an organisation's name counts as one of its aliases, so no alias may be
another organisation's name or alias), with their own minimum length of 5 (`OrganisationAliasSchema`); an event alias
keeps 8, because it is matched across every mail subject, an organisation alias only inside one sentence. `organisationNamed` is the one lookup, used by the Telegram intake, import,
`event venue` and `event intake`. `npm run events -- organisation-identify` edits them.

## No transaction: what a failed write leaves behind

MongoDB here is a standalone server (no replica set), so a transaction is not available. A new organisation or
speaker is created before the event update. If a later write fails, `PartialWriteError` names every write already
made, with ids, and the bot shows that list; nothing is rolled back. `npm run events -- unreferenced` lists
organisations and speakers that no event refers to (venue, co-host, talk, run-of-show segment, agenda), newest first.

## A venue or co-host that was free text in the notes

When a note links a venue or a co-host, every line of the event's notes that names it ("NORVELA offered the room") is offered for
removal as its own field: the record holds the venue now, and the line would say it twice. Other lines stay.

## Short notes: questions, only where the note is silent

A one-line note rarely holds everything. The bot asks when the note does not contain the answer, and only then: never
about something already in the note or already in the record. A question is a proposal answered with one tap, never a
request to type, and questions come one at a time, never as a list.

- **Which event.** The note's own words naming one event: no question. A month alone, a tie, or nothing: "Is this note
  about <event>, <day>? (why)" with Yes / No, one event at a time, the likeliest first; then New event.
- **A span that reads two ways.** "6:30" -> "18:30? [Yes, 18:30] [06:30]"; "03/04" -> day first, the other offered. A
  reading the record already holds is not asked.
- **An unknown organisation.** "X is not a stored organisation. Add it, as a co-host? [Yes, add it] [No]", then "What
  is X? [a user group] [a company] [a venue] [a sponsor]", the likeliest kind first; created only on Write. A kind
  written beside the name ("the Lisbon Python user group") is not asked.
- **A list that already holds others** (co-hosts, an event's talks, one person's email or phone): "joins or replaces?"
  with a button each, unless the note says ("also", "instead"). A single-value field (date, capacity, venue) shows
  "replaces: ..." and its ✓ is the answer.

## What the record gains

- `FieldSource.kind = 'telegram'`, with `noteId` and the quoted span (used by capacity).
- `event.contactDetails[]`: `{ kind: email | phone, value, about?, source }`.
- Collections `telegram_notes` (unique `updateId`) and `telegram_cursor`.
- `organisation.aliases[]`.

## Fields a note can fill

Date, start and end time, city; the venue (a stored organisation or a new venue organisation), its address and
contact person (on the organisation); online (venue mode Virtual); capacity; a co-host (stored organisations only);
food provided; a speaker (stored or new, with no address), added to the event's talks, confirmed for the event only
where the speakers pipeline's transition table allows it; that talk's length and language; emails and phone numbers.

## What the bot refuses

| Input                                                                      | Response                                          |
| -------------------------------------------------------------------------- | ------------------------------------------------- |
| Any other chat id, a group chat, a button from anyone else                 | ignored, no reply                                 |
| A bank detail in a note or a title                                         | not stored, not read; the reply says why          |
| A title, abstract, bio or listing text                                     | never a field; the reply points to `event intake` |
| A span not in the note as written                                          | dropped, with a line saying so                    |
| An ambiguous date or time                                                  | not taken, with the reason                        |
| A photo, a file, a voice message                                           | "text only"                                       |
| An edited message                                                          | not read: send it again                           |
| A button on a note older than 24 hours                                     | expired: send it again                            |
| Write after the record changed                                             | not written: send it again                        |
| A confirmation the pipeline does not allow (idea or declined to confirmed) | not proposed, with the reason                     |

## Commands

`npm run telegram` runs the bot; `npm run telegram -- whoami` prints the chat id of the next message;
`npm run telegram -- dry "<note>"` prints what the bot would propose, from the real model and the real record, and
stores, sends and writes nothing.
In the chat: `/events`, `/missing <n>`, `/cancel`.

## Tests

`test/unit/telegram-values.test.ts`, `telegram-proposal.test.ts`, `telegram-bot.test.ts`, `telegram-apply.test.ts`,
and the model boundary in `event-model-boundary.test.ts`.

## The end of the chain (scoped 16 Dec, not built)

> The expense report was built on 31 Dec, and differs from what is scoped here: `docs/record.md`, "The two files that close
> an event". The closing form is still not built.

What the record is for: the two documents that close an event, produced from it, attached as they are. Nothing is
retyped.

### The expense report, as a filled copy of your own template

- **Totals:** `expenseTotals(lines)` already computes reimbursable, non-reimbursable and per-category totals from the
  record's lines, in cents. Nothing new is computed.
- **Refused, by the shared checks in `src/events/expense-guards.ts`,** the same ones `expense form` uses. Built (30 Dec):
  a row with neither its receipt nor a recorded reason. To add there with `produce`: a receipt with no row; the merged
  PDF's page order not matching the row order; the rows not summing to the stated total.
- **The copy:** `event expense <id> produce --template <blank.xlsx>` writes
  `private/events/<id>/Non-Employee Expense Report <event date>.xlsx`. It is a byte copy of the template with only
  the expense-row cells, the "EXPENSE DATES" From and To, and the two totals rewritten in the sheet XML. Styles,
  formulas, the header and the organiser's constant details are left as they are. Rows use the form's MM/DD/YY, from
  `formDate`. The template's own sample rows (TELEPIZZA, BOLT) are cleared, using the same detection `expense check`
  uses. No dependency: the zip and XML reading in `docx.ts` and `expense-form.ts` already exist. Writing needs a zip
  writer, stored or deflate with `node:zlib`.
- **Checked against itself:** the produced file is read back with `readExpenseForm` and run through `checkForm`
  against the record. Any finding stops it before you see it.
- **Your bank details are not put in by the tool, and not carried in by the template.** The template is the blank
  one, never a workbook that was already filled in.
  `produce` scans the template's XML text with `findBankDetails` and refuses one that matches. You type the wire
  details into the produced copy when you send it, as the form's own rule in `bank-details.ts` already says.
- If there are more expense lines than the template has rows, it is refused with the count. Rows are not inserted
  into a sheet whose formulas sum a fixed range.

### The closing form, answered from the record

- `event closing <id>` prints each closing-form question in the form's own order, with its answer from the record
  and the answer's source (the M7 ledger). It is the same shape as `activationForm()` for the activation form.
  Attendance and what went well or badly come from `outcome`. Speakers and talks come from the record with their
  confirmed status. Expenses come from the totals above.
- A question the record cannot answer is printed as "(not in the record: …)", never filled with a guess.
- **Needed from you before this can be built:** the closing form's questions as the form asks them. A copy of the
  form, or its question list, is not in the repository; only its name is, in `readiness.ts`.
- Recording it as done stays `event produced --what closing_form` / `expense_report`.
