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
  `eventId`, `event`, `date`, `output` (`announcement`, `speaker_post`, `listing`, `thank_you_post`, `mc_script`, `expense_report`), `speakerId`, `speaker`, `state`
  (`produced` or `outdated`), `text`, `textPath`, `image` (absolute paths), `imageFrom` ([below](#where-an-image-came-from)), `files` (the expense report only), `producedAt`, `url`, `changed`, `problem`.
  A `produced` item with something in `changed` was made before that changed: [correct it first](#a-post-that-waits-while-the-record-changes).
- **It is out**: `POST /api/events/<eventId>/published` with `{ output, url, speakerId?, at? }` (`speakerId` for a
  speaker post, `at` an ISO time, now by default). It needs `Content-Type: application/json` and
  `Origin: http://127.0.0.1:3000`, as every write does. The answer is `{ written, what, state, url, at, changed }`.
  Calling it again changes nothing.
- **That route records only what was handed over and waits.** Anything else is refused (422), nothing is recorded, and the
  answer says why: never handed over, blocked, already recorded, the event over. A wrong URL, a Luma page you corrected with no new
  text waiting, and a post that never went through a chat are yours to say, [to the bot](#from-produced-to-published) or with
  `npm run event -- produced`: those two take what was never handed over, and there another URL replaces a wrong one.
  **What it cannot catch**: whether the post is really out, and whether the URL is its own. A chat that hands a text over can
  call this route right after, with nothing published.
- **The announcement's registration link** is the published Luma page's URL, unless the record has a registration link
  of its own. The brief says the same one.
- **That route and the handover are the two exceptions, and are not to be widened.** They have no proposal because
  neither writes a fact: one puts a URL on something the organiser has just said is out, the other keeps a text they read
  before it is published. Dates, speakers, organisations and venues go through a proposal.
- **From the phone**: "the February announcement is published, https://..." to the bot records it at once, handed over or not. It is read
  in code. If it does not name exactly one output, the bot asks and writes nothing.
- **The thank-you post** is the one output of this kind made after the event. It waits for the event day, needs a confirmed
  speaker to thank, and is `ready` from the moment the event starts; how many came is asked for but does not block. Until
  then no text is taken and it cannot be marked published. To the bot: "the November thank-you post is published,
  https://...". It looks among past events for this post only, and "the post" means it while its text waits.
- **The morning list** has it under "Can be done now": [Your list](daily.md#your-list).

### What a chat reads

A chat writes the posts with you; the app writes none. It arrives knowing nothing, so everything it needs is a `GET` on
the page's address (`http://127.0.0.1:3000`). These reads change nothing in the record, and take no file path.

- **`/api/work`**: your list, as the morning report has it ([Your list](daily.md#your-list)), for every event. Here it has
  the title and `eventId`, and each line of `now` has its `output` (the name `/published` takes), `speakerIds` for
  speaker posts, `way` (`chat`, `hand`, `daily run`) and `new`. `/api/waiting` stays the place for the text itself.
- **`/api/events/<id>/facts`**: one event, to write from. `facts` are what the Luma page shows, confirmed speakers only.
  After the event `facts` has the attendance too.
  They also have the registration link and, once there is one, the run of show in its order: only the MC script is compared with it.
  `speakers` has everyone who has not declined, with `confirmed`, `linkedin` and `photo`: one with `confirmed: false` is
  not to be named in a post, and has `(NOT CONFIRMED)` after the name in `runOfShow`. Also the registration link, the activation form's answers, the run of show, the outcome,
  and what each output lacks. The outcome's "what went badly" is for MongoDB's form, not for a post.
- **`/api/events/<id>/slides`**: the slide images, `{ images: [{ name, path, ready }], problem, deck }`, paths absolute.
  They are [drawn when asked for](#the-slide-images), from the deck as it is then: the first time takes 6 to 20 seconds,
  after that nothing until the deck changes. `deck` is which one: `{ sha256, modifiedAt, by }`, `by` being `build` or `hand`.
  `ready: false` is not one to publish, and `why` says so: something on it is missing (`NOT-READY` in its name), it has a
  speaker who is not confirmed now, or [the record has changed](#a-slide-that-shows-what-the-record-no-longer-says) since it was built. The last two are
  read from the record at every call. With no images,
  `problem` says why, and what to run.
- **`/api/post-examples`**: your own posts to write like, and those not to, from the files below.

### The handover

```
POST /api/events/<eventId>/handover
{ "output": "announcement", "text": "...", "slide": "02-opening.png", "facts": [ ... ] }
```

- **It takes** the text, for an `announcement`, a `speaker_post` (with `speakerId`), the `listing`, a `thank_you_post` or the [`mc_script`](#the-mc-script), and the `name` of one
  of the event's slides (optional; not for the script). Any other field is refused, and nothing in the record's facts can be changed here.
- **Only a `ready` output, or its own text that waits.** To correct a text before it is published, send it again with
  `"replace": true`: without it the answer is a refusal, so that a chat that knows nothing of the first text does not write over it.
  The image that waits stays, unless `slide` names another. The facts are compared again. A post that is out is not replaced.
- **A Luma page that is up is not handed over.** When it is out of date, correct the page itself and tell the bot it is published, with
  its URL: that records that it shows what the record says now. `/published` refuses it, because no text waits.
- **A refusal says what to do next**: the field that is wrong in the body, the header that is missing, the call to make instead.
- **`facts` goes back exactly as `/facts` gave it**, so keep that answer in a file rather than typing it again. It is
  compared with the record and not stored (the record's own facts are kept beside the text). The whole list, not a hash: a hash could say only that something changed.
- **If a fact changed while the text was being written**, the answer is 409 and nothing is recorded: `changed` has each one
  with `was` and `now`, and `facts` is the list to send back. Correct that in the text and send it again. A speaker's
  post is not refused for another speaker's talk, nor a thank-you for anything but the title, date, venue, co-hosts,
  attendance, and the speakers with their titles. Who ran the evening is in the run of show, and is not compared.
- It needs the same `Content-Type` and `Origin` as every write. The answer is `{ what, image, imageFrom }`. `image` is the
  copy that is kept, by its absolute path: publish that one, because it is the one the record speaks of. The slide is
  drawn from the deck as it is at the handover, which may have been edited since `/slides` was read.

### The MC script

The sheet the organiser reads from on the evening. A chat writes it and hands it over like a post, as `mc_script`, with no image. It is not
published: `/published` does not take it, there is no URL, and nothing is recorded afterwards. Your list says "written, to read from on the
evening". It is in `/api/waiting` until the event is over, and stays in the record and in `private/events/<id>/outputs/`.

- **It needs a run of show**, and is blocked without one. The start and end times, a title, a duration and "about the author" for each confirmed
  speaker are asked for, and do not block.
- **It is out of date** when the times, the venue, a co-host, the order of the evening, or a confirmed speaker's name, role, talk or bio change.
- **From `/facts`**: the times, the venue, the co-hosts, each confirmed speaker's affiliation and "about the author" (the bio), and `runOfShow`. The next event is
  in `/api/work`. What MUG Lisbon is, the house rules and the code of conduct are not in the record: the chat has them from you.

### A post that waits while the record changes

Every text keeps the facts it was written from until it is published, and they are compared with the record at every read: the ones
the handover compares, so a speaker's post is not stale for another speaker's talk. A picture keeps what the record said
of its slide, which has things no text does: the short titles and the logos. What differs is in `changed` ("start time: 18:30 -> 19:00", "on
the image, event title: ... -> ..."), on the event's page, and in your list: "written, to publish; the record has changed since". A fact
changed back clears it. Nothing is blocked: you may have nothing to correct, and `published` records what you say is out.

To correct it, the chat reads `/facts` again and sends the text with `"replace": true`. A picture that shows something old is not kept with
the new text: the answer is a refusal that asks for a slide. Once a post is published it is `done`, and is not compared any more.

**Not compared:** a text handed over before 2026-12-31, which kept no facts, and what is on a picture you hand over yourself with
`--image`. For that picture only the deck is compared, when it is a slide made here.

### Where an image came from

The deck may have been edited by hand, so a slide's name does not say what its picture shows. Each image says which deck it
was drawn from, in two places:

- **On the slide** (`deck` in `/slides`): the deck now. It is a statement about this moment and is not stored in the record.
- **On the handover** (`imageFrom`): `slide`, `deckSha256`, `deckModifiedAt`, `deckBy`. This is the record. `deckBy` is decided
  then, `build` (as the generator left it) or `hand` (edited since, or not its own): what the builds wrote moves on. It
  goes with the post when it is published, so a published post keeps it.

`event -- show` says it for what waits and what is out: "02-opening.png, from your own edit of the deck (saved ..., first 12 of
the checksum); the deck has changed since". That last part is compared at every read and never stored; a drive that cannot be read is said
as that, never as a change. While a post waits, a deck that has moved on is in `changed`, and in your list: "written, to
publish; the deck has changed since its image was made". It is the whole deck that is compared: a change to another slide counts.

`event -- handover --image <file>` records it too when the file is one that `npm run deck -- slides` made. For any other file
(a photo, a screenshot) there is no `imageFrom`, and the command says so.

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

The [daily run](daily.md#the-expense-report) makes it, from the morning after the event; `npm run event -- expense <id>
produce` makes it when you ask. Both go through `makeReport` (`src/events/expense-produce.ts`) and the same checks:
[the record](record.md#what-the-expense-report-guarantees-today). It is two files, `form` (.xlsx) and `receipts` (.pdf): they are in
`GET /api/waiting` under `files`, with `text` null, and the morning list has the line "expense report: produced, 2 files waiting
to attach". It is not published, so it has no URL and the `published` route does not take it. You attach both to the closing
form yourself, then `npm run event -- produced <id> --what expense_report`.

- **No file is ever written over.** Each has its time in its name. Made again while it waits, the new pair takes its place,
  and the earlier pairs stay on the handover as `replaced`: one of them may be the one you attached.
- **Done keeps what was attached**: the two files, and the rows they show. If the report was made more than once,
  `--file <the form's name>` says which one you attached; without it, the newest.
- **A receipt that comes after that** makes the record and the attached report differ. The output stays `done`, with what
  changed and the files you attached; `event -- missing`, the page and the morning report say so. Nothing new is made until
  you run `produce`; that one then waits like the first. To leave it as it is, record it as done again: it is then done with
  the rows the record has now, and no file is named as attached.

**When the Luma page is out of date.** The facts its text was written from are kept with it, and compared with the record
at every read (`src/events/listing-facts.ts`): nothing has to remember to flag it, and a fact changed back makes it
`live` again. The facts are: title, date, start and end time; the venue (or online), its name and address; each
co-host; the listing's headline, description, closing text, free entry, food, registered-people-only, registration
notice, speaker form and community page links; and for each **confirmed** speaker, that they are on it, their name,
affiliation, talk title, abstract, about the author, language, duration, LinkedIn and photo. Not the registration link
(it is the page), capacity, city, deck titles, run of show or notes. After the event the page is `done`.

## The event deck (M12)

`deck.pptx`, made from the MongoDB design kit and the record: the intro, the opening (solo, or
joint with the co-host's logo), one slide per talk, the closing. No model is used, and the kit is filled, not redesigned. Spec: `specs/M12-deck.md`.

**No slide of the deck has a registration link** (decided 2026-12-30 and 31; the kit no longer has a place for one). The deck
is what is on screen in the room, and everyone looking at it has already registered. `listing.registrationUrl` stays on the
record, for the post's text and the Luma page; the deck does not read it, and it blocks no slide.

**Which talk slide.** The kit has two sets: A has the title on the dark half and the speakers on the light one, B is its
mirror, and each has a slide for one, two, three and four speakers. How many give the talk picks the slide; the talk's number
picks the set, in turn, so that talks alternate. More than four is refused with the count.

**An image with a light and a dark version is chosen by the tone of the half it lands on**, never by the slide's number or a
setting of the event: the same speaker is on light as talk 1 and on dark as talk 2. The tones are `SETS` in
`tools/deck/deck.py`. The co-host's logo has both: it stands beside MongoDB's at the foot of a talk slide, on the title half.

```bash
npm run deck -- check <eventId>               # what each slide is blocked on; writes nothing
npm run deck -- build <eventId>               # deck.pptx, in the event's folder under DECK_OUTPUT_DIR (a private local one by default); no images
npm run deck -- slides <eventId>              # the images of the deck as it is now, your own edits included
npm run deck -- build <eventId> --out <root>  # under another assets root, for this run
npm run deck -- prove                         # does LibreOffice draw the kit's fonts at their measured width?
npm run events -- organisation-logo <orgId> --file <svg|pdf|png|jpg> [--for "main slide"|venue|"dark background"|"light background"]   # or send it to the bot, below
npm run event -- set <eventId> --field speakers.<id>.displayTitle --value "..."   # when a title does not fit
```

It is rebuilt whole on every run, so a later time or speaker is picked up by running it again. A slide on which the
kit's own text still shows is made, reported as blocked, and its image will have `NOT-READY` in the name. Talks are numbered
by the run of show; send the bot "talk 2, speakers Ana Ferreira and Bea Two" to say who gives one. If a file there is not as the generator left it, it **stops and writes nothing**; `--overwrite` goes
on and keeps a copy. `npm run daily` rebuilds every
upcoming deck and reports what is blocked; a missing photo is reported once, not every morning.

### The slide images

**A build makes no image**, and neither does the daily run. They are drawn when one is asked for (`/slides`, a handover that names a
slide, `npm run deck -- slides`), from `deck.pptx` as it is at that moment: a slide you edit at 09:00 is what a post at 11:00
shows. They are drawn by the request itself and not by a command you are told to run, because a chat asking for a slide is the moment
it should exist.

- They are kept in `private/deck/slides/<eventId>/`, in a folder named after the deck's checksum, for the last two decks. A deck
  that changed has another folder, so an image is never older than its deck. Nothing is written beside the deck on the drive;
  the images that older builds left in `slides/` there are taken away by the next build, unless one was changed since.
- **A deck edited by hand**: a slide keeps its name while it has at least half of the words only it had, wherever it was moved to.
  One that is not recognised is `NN-your-slide.png`. A slide that lacked something when it was built stays `NOT-READY`: what you
  put there by hand is not seen. When it is complete, hand it over yourself with `event -- handover --image`.
- A hidden slide is not drawn. A deck saved without the kit's fonts inside is refused, because LibreOffice would draw others.
- **An event that is over** has its images as long as it has a deck; without one, `npm run deck -- build` still makes it.
- LibreOffice's trouble is found when an image is asked for, not at 07:00: `npm run deck -- prove` looks ahead of time.

#### A slide that shows what the record no longer says

A build keeps what it printed on each slide: the date and time (on the opening and every talk), the event's title, the venue and
its address, the talk's title, each speaker's name, role and company, and which photo and logo files. That is compared with the record
each time the slides are asked for, and at a handover. A difference makes the slide not ready at once, and `why` says it: "time (06:30 PM -
08:30 PM -> 07:00 PM - 08:30 PM)". Only the slides it is printed on stop. A fact changed back makes them ready again.

**A deck edited by hand is asked differently**, because no build touches it: you may have put the new time there yourself. There the words on
the slide decide: it is ready once it shows the new value and not the old one. A photo or a logo cannot be read like that, so a new one
on the record stops the slide until you hand it over yourself. While the record has not changed, what you wrote by hand is not questioned.

After the handover the picture is compared too: [a post that waits](#a-post-that-waits-while-the-record-changes).

The deck is made without its images, and is not `produced`: that stage is for what leaves the system. A post never waited for a
slide, so your list offers it whether or not one was ever drawn, and it can go out with no image.

The folder is `YYYYMMDD MUG - partners - venue`, named from the record and found by its date alone, so it can be renamed.
A speaker's photo comes from you: send it to the bot with the note about them as its caption. Nothing is fetched.

An organisation's logo is sent the same way, with "<organisation> logo for the main slide" as the caption of the same message; as a file it
stays as it is. A name that is not stored exactly is asked about, closest first, and no organisation is created from it.
The logo is fitted whole in its place, never stretched or cropped; a square one is said not to fill it.

An SVG, or a PDF of one page, is drawn to a transparent PNG 2400 pixels on its long side, and kept beside it. It is drawn by
macOS (AppKit, and the receipts' PDFKit) in a sandbox with no network and none of your files. An SVG with a script, XML
entities or a reference out of the file is refused, and so is an EPS.

An organisation has **one logo per purpose**: what it is for, in the caption's words. There are four: **the main slide**, for a co-host
("<organisation> logo for the main slide", also "opening slide"), and **the venue card**, for whoever hosts the event
("<venue> venue logo"). The venue's is required: without it the opening slide is not made. It is on a dark card, so a
transparent logo has to be in light letters. It is the venue's, and the next event there does not ask for it again. The co-host's logo on the **talk slides** is two: "<organisation> logo for a dark background" (light letters: talks 1, 3, ...) and "<organisation> logo for a light background" (dark letters: talks 2, 4, ...). A slide without its own is made and is NOT-READY. "Dark logo" alone may mean either, and is asked about. With no purpose in the caption the bot asks which slide, one tap; one
it does not know is said back, with the list, and never guessed. A slide whose purpose has no logo is blocked, and another
purpose's logo is never used for it. Purposes are one table, `LOGO_PURPOSES` in `src/domain/organisation-logo.ts`.

**The folder is a cloud drive's.** A file that is there is written in place, the same file with other contents: a temporary
file renamed over it, or a delete and a new one, can look like a deletion to the drive's app. The folder is renamed only when the record's names change. The daily run waits half a
minute after writing and reads every deck back: one that is not there is in the morning report, "the deck is blocked on a
file that is not there", and the run counts as failed. One that went later is reported by the next run, which has made it
again. `npm run deck -- build` reads back too, at once.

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
