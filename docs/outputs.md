# Outputs

## From produced to published

An output that leaves the system (the announcement post, a speaker's post, the Luma page, the thank-you post) has a stage between "can be
produced" and "published": its text and any image exist, and nothing has gone out. That stage is `produced`, and it is
the handover to a chat. In the record it is `handovers`; the older `produced` list still means done.

```
blocked -> ready -> produced -> done                      a post: produced once
blocked -> ready -> produced -> live <-> outdated         the Luma page: created once, then updated
```

- **A chat hands over** the text it wrote with you: `POST /api/events/<eventId>/handover`, [below](#the-handover). From
  the terminal, `event -- handover` does it with a file. The text and the image are copied to
  `private/events/<id>/outputs/`. Refused while the output is blocked, and once a post is published.
- **What waits, across all events**: `GET /api/waiting` answers `{ items: [...] }`, soonest event first. Each item has
  `eventId`, `event`, `date`, `output` (`announcement`, `speaker_post`, `listing`, `thank_you_post`, `expense_report`), `speakerId`, `speaker`, `state`
  (`produced` or `outdated`), `text`, `textPath`, `image` (absolute paths), `files` (the expense report only), `producedAt`, `url`, `changed`, `problem`.
  A `produced` listing with something in `changed` was written before a fact changed: its text is stale.
- **It is out**: `POST /api/events/<eventId>/published` with `{ output, url, speakerId?, at? }` (`speakerId` for a
  speaker post, `at` an ISO time, now by default). It needs `Content-Type: application/json` and
  `Origin: http://127.0.0.1:3000`, as every write does. The answer is `{ written, what, state, url, at, changed }`.
  Calling it again changes nothing; another URL replaces a wrong one.
- **The announcement's registration link** is the published Luma page's URL, unless the record has a registration link
  of its own. The brief says the same one.
- **That route and the handover are the two exceptions, and are not to be widened.** They have no proposal because
  neither writes a fact: one puts a URL on something the organiser has just said is out, the other keeps a text they read
  before it is published. Dates, speakers, organisations and venues go through a proposal.
- **From the phone**: "the February announcement is published, https://..." to the bot does the same, at once. It is read
  in code. If it does not name exactly one output, the bot asks and writes nothing.
- **The thank-you post** is the one output of this kind made after the event. It waits for the event day, needs a confirmed
  speaker to thank, and is `ready` from the moment the event starts; how many came is asked for but does not block. Until
  then no text is taken and it cannot be marked published. To the bot: "the November thank-you post is published,
  https://...". It looks among past events for this post only, and "the post" means it while its text waits.
- **The morning list** has it under "Can be done now": [Your list](daily.md#your-list).

### What a chat reads

A chat writes the posts with you; the app writes none. It arrives knowing nothing, so everything it needs is a `GET` on
the page's address (`http://127.0.0.1:3000`). These reads write nothing, and take no file path.

- **`/api/work`**: your list, as the morning report has it ([Your list](daily.md#your-list)), for every event. Here it has
  the title and `eventId`, and each line of `now` has its `output` (the name `/published` takes), `speakerIds` for
  speaker posts, `way` (`chat`, `hand`, `command`) and `new`. `/api/waiting` stays the place for the text itself.
- **`/api/events/<id>/facts`**: one event, to write from. `facts` are what the Luma page shows, confirmed speakers only.
  After the event `facts` has the attendance too.
  `speakers` has everyone who has not declined, with `confirmed`, `linkedin` and `photo`: one with `confirmed: false` is
  not to be named in a post. Also the registration link, the activation form's answers, the run of show, the outcome,
  and what each output lacks. The outcome's "what went badly" is for MongoDB's form, not for a post.
- **`/api/events/<id>/slides`**: the slide images, `{ images: [{ name, path, ready }], problem }`, paths absolute.
  `ready: false` is a slide with something missing (`NOT-READY` in its name): not one to publish. With no images,
  `problem` says why.
- **`/api/post-examples`**: your own posts to write like, and those not to, from the files below.

### The handover

```
POST /api/events/<eventId>/handover
{ "output": "announcement", "text": "...", "slide": "02-opening.png", "facts": [ ... ] }
```

- **It takes** the text, for an `announcement`, a `speaker_post` (with `speakerId`), the `listing` or a `thank_you_post`, and the `name` of one
  of the event's slides (optional). Any other field is refused, and nothing in the record's facts can be changed here.
- **Only a `ready` output.** A text that already waits is not replaced from a chat: `event -- handover` does that.
- **`facts` goes back exactly as `/facts` gave it**, so keep that answer in a file rather than typing it again. It is
  compared with the record and not stored. The whole list, not a hash: a hash could say only that something changed.
- **If a fact changed while the text was being written**, the answer is 409 and nothing is recorded: `changed` has each one
  with `was` and `now`, and `facts` is the list to send back. Correct that in the text and send it again. A speaker's
  post is not refused for another speaker's talk, nor a thank-you for anything but the title, date, venue, co-hosts,
  attendance, and the speakers with their titles. Who ran the evening is in the run of show, and is not compared.
- It needs the same `Content-Type` and `Origin` as every write. The answer is `{ what, image }`.

### Post examples

Text files (`.txt` or `.md`), one post each, that you edit in any editor. They are read at every call.

```
private/posts/
  announcement/    event announcements
  speaker/         speaker posts
  thanks/          thank-you posts after an event
  not-like-this/   posts that did not work; the first line says why: "Why: too many hashtags"
```

A file that is not read (another type, empty, a link) is named in `skipped`. `npm run init` says which folders are empty.

### The expense report

`npm run event -- expense <id> produce` hands over two files, `form` (.xlsx) and `receipts` (.pdf), the same way: they are in
`GET /api/waiting` under `files`, with `text` null, and the morning list has the line "expense report: made, to attach to the
closing form". It is not published, so it has no URL and the `published` route does not take it. You attach both to the closing
form yourself, then `npm run event -- produced <id> --what expense_report`. A line corrected in between is named in
`changed`: run `produce` again, and the new files replace the ones that wait. What it checks first:
[the record](record.md#what-the-expense-report-guarantees-today).

**When the Luma page is out of date.** The facts its text was written from are kept with it, and compared with the record
at every read (`src/events/listing-facts.ts`): nothing has to remember to flag it, and a fact changed back makes it
`live` again. The facts are: title, date, start and end time; the venue (or online), its name and address; each
co-host; the listing's headline, description, closing text, free entry, food, registered-people-only, registration
notice, speaker form and community page links; and for each **confirmed** speaker, that they are on it, their name,
affiliation, talk title, abstract, about the author, language, duration, LinkedIn and photo. Not the registration link
(it is the page), capacity, city, deck titles, run of show or notes. After the event the page is `done`.

## The event deck (M12)

`deck.pptx` and one image per slide, made from the MongoDB design kit and the record: the intro, the opening (solo, or
joint with the co-host's logo), one slide per talk, the closing. No model is used, and the kit is filled, not redesigned,
with one deliberate exception, below. Spec: `specs/M12-deck.md`.

**Decision (2026-12-30, extended to the talk slides 2026-12-31): no slide of the deck has a registration link.** The kit has
"Register at ..." on the openings and the talk slides; the generator takes that block off, and nothing replaces it. On the
opening, the venue's full address is under the venue's name, where the kit has its place.
The deck is what is on screen in the room, and everyone looking at it has already registered. A link burned into an image
cannot be corrected later; the text of a post can. The opening is also the announcement post's image: there too the link
belongs in the text, and the address is the first thing a reader wants. This is the first intentional
departure from the kit. Until then it was only ever filled. `listing.registrationUrl` stays on the record, for the post's text
and the Luma page, and blocks no slide.

```bash
npm run deck -- check <eventId>               # what each slide is blocked on; writes nothing
npm run deck -- build <eventId>               # the event's folder under DECK_OUTPUT_DIR (a private local one by default)
npm run deck -- build <eventId> --out <root>  # under another assets root, for this run
npm run deck -- prove                         # does LibreOffice draw the kit's fonts at their measured width?
npm run events -- organisation-logo <orgId> --file <svg|pdf|png|jpg> [--for light|dark]   # or send it to the bot, below
npm run event -- set <eventId> --field speakers.<id>.displayTitle --value "..."   # when a title does not fit
```

It is rebuilt whole on every run, so a later time or speaker is picked up by running it again. A slide on which the
kit's own text still shows is made, reported as blocked, and its image has `NOT-READY` in the name. Talks are numbered
by the run of show; send the bot "talk 2, speakers Ana Ferreira and Bea Two" to say who gives one. If a file there is not as the generator left it, it **stops and writes nothing**; `--overwrite` goes
on and keeps a copy. `npm run daily` rebuilds every
upcoming deck and reports what is blocked; a missing photo is reported once, not every morning.

The folder is `YYYYMMDD MUG - partners - venue`, named from the record and found by its date alone, so it can be renamed.
A speaker's photo comes from you: send it to the bot with the note about them as its caption. Nothing is fetched.

An organisation's logo is sent the same way, with "<organisation> logo for the main slide" as the caption of the same message; as a file it
stays as it is. A name that is not stored exactly is asked about, closest first, and no organisation is created from it.
The logo is fitted whole in its place, never stretched or cropped; a square one is said not to fill it.

An SVG, or a PDF of one page, is drawn to a transparent PNG 2400 pixels on its long side, and kept beside it. It is drawn by
macOS (AppKit, and the receipts' PDFKit) in a sandbox with no network and none of your files. An SVG with a script, XML
entities or a reference out of the file is refused, and so is an EPS.

An organisation has **one logo per purpose**: what it is for, in the caption's words. There is one purpose now, **the main
slide** (the opening, also accepted as "opening slide"). With no purpose in the caption the bot asks which slide, one tap; one
it does not know is said back, with the list, and never guessed. A slide whose purpose has no logo is blocked, and another
purpose's logo is never used for it. Purposes are one table, `LOGO_PURPOSES` in `src/domain/organisation-logo.ts`.

**A missing file blocks its output, and nothing else** (`src/events/needed-files.ts`): with no kit, or no Python for the
tool, the deck is `blocked` and says which file goes where, and the daily run is not a failed one. The expense report waits
the same way for your signature, the blank form and LibreOffice. The disk is read each time, so a file put there counts at
once; an output already made is not blocked by a file that has gone since. A kit that is there but is not the measured one
is still a failure: something changed.

Set up once: the kit at `private/deck/kit.pptx` (its SHA-256 is checked on every run), LibreOffice, and

```bash
python3 -m venv private/deck/venv && private/deck/venv/bin/pip install -r tools/deck/requirements.txt
private/deck/venv/bin/python tools/deck/test_deck.py   # the tool against the real kit; not part of npm test
```
