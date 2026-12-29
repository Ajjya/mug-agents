# M5: the event record

One structured place holding what an event is, which replaces the organiser's Word document and which every later
milestone reads from, including the expense report built from receipts.

## Fields, and the document each comes from

A = the MUG New Event Activation Form (first page only), B = the organiser's event document, C = the non-employee
expense report.

| Field                                                                                                                                                                          | Source                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| organiser name, email (config, not per event)                                                                                                                                  | A, C                              |
| `city`, `venue.mode` (a venue, Virtual, TBC)                                                                                                                                   | A                                 |
| `capacity` (expected size), **with its source**: a linked message and sentence, pasted text, the organiser, or the planner's estimate                                          | A                                 |
| `date`, `coHostOrganisationIds`, `venueOrganisationId` (name and address live on the organisation)                                                                             | A, B                              |
| `startTime`, `endTime`                                                                                                                                                         | B                                 |
| `listing`: `headline`, `description`, `outro`, `free`, `foodProvided`, `registrationRestricted`, `registrationNotice`, `registrationUrl`, `speakerFormUrl`, `communityPageUrl` | B                                 |
| `speakers[]`: `speakerId`, `affiliation`, `language`, `title`, `abstract`, `aboutTheAuthor`, `durationMinutes`                                                                 | B                                 |
| `speakers[].photo`, `speakers[].deck`, `photos[]` (the event's own; HEIC converted to JPEG, original kept)                                                                     | files the organiser supplies      |
| `runOfShow[]`: `kind`, `speakerId`, `presenter`, `runBy` (a contact, or the organiser from config; free text only for someone not in contacts), `notes`                        | B                                 |
| `venue.contactId`, `venue.arrivalTime`                                                                                                                                         | linked mail (§5.2)                |
| `outcome`                                                                                                                                                                      | the closing form, after the event |
| `expenses[]`: date, merchant, description, category, currency, amount, reimbursable, reasons, the receipt and its printed lines                                                | C, from confirmed receipts        |

Changed on the speaker, from the agreed overlap review: `bio` is renamed `searchSummary` (the organiser's summary used
for search, never published; the published bio is the event's `aboutTheAuthor`), and `photoUrl` is removed (it held a
value only on the two smoke-test speakers). The Speakers agent now chases the bio and the photo of the TALK, on the
event record. `npm run migrate-speaker-m5 -- --write` was run on the dev database: 20 renamed, 2 `photoUrl` removed.

## The import test: Meetup.docx creates the March event

Dry run against the real document (nothing written: the confirmations are the organiser's): 45 proposals, every one
beside the line it came from. Every line of the document has a place or is read as structure; nothing was unplaced.
What the run surfaced:

- **No year** in "Data: 19th March": offered as 2025 (Wednesday), 2026 (Thursday), 2027 (Friday), and asked. The
  organiser chose 2026 at the import; the evidence was the old expense template's period, 18–19 March 2026. (That
  template's lines are the November ones, so its period was left over from March.)
- **Title conflicts, both offered, none picked:** two speakers whose title is punctuated or capitalised differently in
  the listing and in their own block.
- A confirmed speaker listed with no talk is proposed as the host talk's presenter (a stored speaker), not as a speaker
  with empty fields.
- **Run of show:** a misspelled surname is matched to the speaker approximately, and says so. A first name alone is
  matched to a co-organiser contact, for confirmation. Names in no co-organiser contact are kept as free text and
  reported, to add as contacts.
- **Absent from the document:** the registration link ("Register now" has no URL behind it).
- The venue and the co-host match stored organisations; the document's address equals the
  stored one.

`event brief` of the resulting record was rendered in memory from the real document (title variants chosen as the
speaker blocks write them, for the preview only) and reads as the original: listing, speakers, details, the three
speaker blocks with abstract, about the author, LinkedIn and duration, and the run of show.

## Intake on a real message, and what was refused

One speaker's block from the document, pasted as a speaker message, one model call (gemma4:31b, valid on the first
attempt): name, language, title, the full three-paragraph abstract, the full three-paragraph "about the author", the
LinkedIn URL and "30 minutes", each a verbatim span; affiliation came back empty, correctly (that block does not say
it). Refused, by tests: a bio with one word changed, a title with its case tidied, an invented LinkedIn URL, a
non-LinkedIn value in the LinkedIn field, any email address.

## Suggest on the February mail, and capacity's source

7 linked messages, redacted. The record's capacity was **60** with no source at all; the venue's mail says **50** ("The
room has seats for 50 people.", reworded here, in a thread linked to the event). Capacity now
carries its source; the organiser decided 50, which is stored with that message and sentence. A number with no source
shows as NO SOURCE and is listed by `missing`. Not a value: arrival "30 minutes before the event time". Dropped as
not verbatim: a city and a venue name. The acceptance line about proposing the venue address from mail is **struck**
from the spec: the address comes from the venue organisation, and the mail does not contain it. The spec now requires
any criterion that depends on mail to be checked against the stored mail first.

## Receipts on the real November receipts: one line per receipt, accepted

`receipts` asks nothing: it derives every field and prints one table. One receipt is one line at its printed total;
nothing is recomputed from item lines, and nothing about reimbursability is derived from them (the organiser handles
that in the database). The model reads item names for the description only. The November draft, accepted, has
four receipts: a supermarket, a pizzeria and two rides, all reimbursable (the table is not reproduced here). A ride shows
"Bolt" by rule; the driver's company is kept on the line as the receipt's issuer. The pizzeria receipt is a photo read
by OCR; its merchant is left as read, to be checked against the paper receipt.

## The check against the form actually filed for November

`expense check --form` compares the filed form with the record (and any draft not yet accepted) and changes nothing.
What is left: every row, From and To and the signature dated 11 April 2026, because 04/11 was typed into a MM/DD/YY
field (4 November is 11/04/26); the pizzeria spelled one way on the form and another in the OCR reading;
the descriptions; and two that are the blank template's sample phrase, word for word ("TAXI TO THE VENUE"), reported
the way the template's sample rows are. Descriptions are pinned per receipt file and never rewritten once accepted;
`expense list` names the two receipt files from an earlier run that no line points to.

## `missing`: preconditions, not dates

Each output is **blocked** (what must exist first, and whose work it is), **ready**, or
**done** (recorded with `event produced`). Blocked and ready both carry the guidance date
as a position: "The form suggests 8 weeks before the event — that is 29 December, 13 days
away"; once passed, "that was 29 December; you are 6 weeks out". Nothing is refused or
called late. On the February event every
output is blocked: no venue organisation (NORVELA is only in the notes) and no speaker on
the record.

## Models: exactly three places

`speaker-intake`, `suggest` and `receipt-read` (whose module also asks for the description, node `receipt-describe`). `test/unit/event-model-boundary.test.ts` asserts the set, that the CLI
obtains the model in exactly those three branches, and records as properties that the import, the expense rules, the
form reader and the receipt text reader reach no model, transitively.

## What does not fit, or is open

- The old expense template (with a wire-transfer block) is dropped; the bank-detail guard stays.
- `agenda` (pre-M5) overlaps `speakers` and `runOfShow`. Empty on every event; the Speakers agent reads it for
  `talk_slot`. To resolve when a timed agenda is built.
- The activation form's later pages are still unseen.
- The pizzeria merchant, as OCR read it, is to be checked against the paper receipt and set with `expense set`.
