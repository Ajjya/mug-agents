# Outputs

## From produced to published

An output that leaves the system (the announcement post, a speaker's post, the Luma page) has a stage between "can be
produced" and "published": its text and any image exist, and nothing has gone out. That stage is `produced`, and it is
the handover to a chat. In the record it is `handovers`; the older `produced` list still means done.

```
blocked -> ready -> produced -> done                      a post: produced once
blocked -> ready -> produced -> live <-> outdated         the Luma page: created once, then updated
```

- **A generator hands over** with `Publications.handOver` (or `event -- handover`): the text and the image are copied to
  `private/events/<id>/outputs/`. Refused while the output is blocked, and once a post is published. No post or listing
  generator exists yet; this is the call it makes when it finishes.
- **What waits, across all events**: `GET /api/waiting` answers `{ items: [...] }`, soonest event first. Each item has
  `eventId`, `event`, `date`, `output` (`announcement`, `speaker_post`, `listing`), `speakerId`, `speaker`, `state`
  (`produced` or `outdated`), `text`, `textPath`, `image` (absolute paths), `producedAt`, `url`, `changed`, `problem`.
  A `produced` listing with something in `changed` was written before a fact changed: its text is stale.
- **It is out**: `POST /api/events/<eventId>/published` with `{ output, url, speakerId?, at? }` (`speakerId` for a
  speaker post, `at` an ISO time, now by default). It needs `Content-Type: application/json` and
  `Origin: http://127.0.0.1:3000`, as every write does. The answer is `{ written, what, state, url, at, changed }`.
  Calling it again changes nothing; another URL replaces a wrong one.
- **That route is the exception, and is not to be widened.** It has no proposal because the organiser has just said yes
  in the chat, and a wrong call can only put a bad URL on something already published. Dates, speakers, organisations
  and venues go through a proposal.
- **From the phone**: "the February announcement is published, https://..." to the bot does the same, at once. It is read
  in code. If it does not name exactly one output, the bot asks and writes nothing.
- **The daily digest** ends with a line of counts when anything waits ("2 posts waiting to publish · Luma page not created
  yet", or "Luma page out of date"), and has no such line otherwise.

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

**Decision (2026-12-30): the opening slide has no registration link.** The kit has "REGISTER AT: ..." at the bottom right;
the generator takes that block off, and the venue's full address is under the venue's name, where the kit has its place.
The slide does two jobs. In the room a registration link means nothing, because everyone has arrived; on the announcement
post the link belongs in the post's text, and the address is the first thing a reader wants. This is the first intentional
departure from the kit. Until then it was only ever filled. The talk slides keep the kit's registration line, so a missing
`listing.registrationUrl` still blocks them, but no longer the opening.

```bash
npm run deck -- check <eventId>               # what each slide is blocked on; writes nothing
npm run deck -- build <eventId>               # the event's folder under DECK_OUTPUT_DIR (a private local one by default)
npm run deck -- build <eventId> --out <root>  # under another assets root, for this run
npm run deck -- prove                         # does LibreOffice draw the kit's fonts at their measured width?
npm run events -- organisation-logo <orgId> --file <svg|pdf|png|jpg> [--for light|dark]   # or send it to the bot, below
npm run event -- set <eventId> --field speakers.<id>.displayTitle --value "..."   # when a title does not fit
```

It is rebuilt whole on every run, so a later link or speaker is picked up by running it again. A slide on which the
kit's own text still shows is made, reported as blocked, and its image has `NOT-READY` in the name. Talks are numbered
by the run of show; send the bot "talk 2, speakers Ana Ferreira and Bea Two" to say who gives one. If a file there is not as the generator left it, it **stops and writes nothing**; `--overwrite` goes
on and keeps a copy. `npm run daily` rebuilds every
upcoming deck and reports what is blocked; a missing photo is reported once, not every morning.

The folder is `YYYYMMDD MUG - partners - venue`, named from the record and found by its date alone, so it can be renamed.
A speaker's photo comes from you: send it to the bot with the note about them as its caption. Nothing is fetched.

An organisation's logo is sent the same way, with "<organisation> logo" as the caption of the same message; as a file it
stays as it is. A name that is not stored exactly is asked about, closest first, and no organisation is created from it.
The logo is fitted whole in its place, never stretched or cropped; a square one is said not to fill it.

An SVG, or a PDF of one page, is drawn to a transparent PNG 2400 pixels on its long side, and kept beside it. It is drawn by
macOS (AppKit, and the receipts' PDFKit) in a sandbox with no network and none of your files. An SVG with a script, XML
entities or a reference out of the file is refused, and so is an EPS. A logo has **two versions**, for light and for dark
backgrounds: send each in its own message. Add "for light background" or "for
dark background" to the caption (or "on dark", or "для тёмного фона"): it is saved with no question unless the picture's
own luminance says the other. A bare "dark" is read as the background, and one tap corrects it. The
co-host's place on the joint opening takes the version for dark backgrounds, always; which place takes which is one table,
`LOGO_SLOTS` in `src/domain/organisation-logo.ts`. When only the other version is stored the slide is blocked and says which
is missing, and one is never made from the other.

Set up once: the kit at `private/deck/kit.pptx` (its SHA-256 is checked on every run), LibreOffice, and

```bash
python3 -m venv private/deck/venv && private/deck/venv/bin/pip install -r tools/deck/requirements.txt
private/deck/venv/bin/python tools/deck/test_deck.py   # the tool against the real kit; not part of npm test
```
