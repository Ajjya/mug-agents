# M12: the event deck

From the event record: `deck.pptx`, and one PNG per slide when one is asked for (section 4a). The MongoDB design kit is the source of every slide. It is
filled, not redesigned, with one deliberate exception (2a); no model is used, nothing is fetched.

## 1. The folder

`<assets root>/<YYYYMMDD> MUG - <partners> - <venue>/`, the convention the root already has. The day is the local one, the
names are the record's as it is now, and a part the record lacks is left out. It holds only what is a file: `deck.pptx`,
`receipts.pdf`, `expenses.xlsx`. Facts stay in the app: no post text, no brief, no "to publish" folder.

The name can change, so the folder is **found by its date prefix** and by nothing else. Two folders with one prefix: stop
and ask. When the record's names change the folder is renamed, if it still has the name the generator gave it; one named by
hand is used and left as it is.

The generator owns `deck.pptx`, and touches nothing else. The root is `DECK_OUTPUT_DIR` (or `--out`). A root that does not exist is refused, not created: it
is a Drive that is not mounted. A place that resolves outside the root is refused.

## 2. The kit

Slides: 1 intro, 2 opening, 3 joint opening, 4 to 7 the talk in set A for one, two, three and four speakers, 8 to 11 the
same in set B, 12 closing. The deck is 1, then 2 or 3, then one talk slide per talk (section 5), then 12. The kit is read from `DECK_KIT` and its SHA-256 must be `DECK_KIT_SHA256`: shapes and
fonts were measured on that file, so another one stops the run.

- The kit's fonts may be plain (Google Slides) or compressed (PowerPoint): `tools/deck/mtx.py` reads the second.
- Shapes are found by the kit's text, never by name. Only the run whose text changes is touched.
- Speaker blocks and photo places are sorted separately, top first and then left: their document orders differ.
  Unused ones are taken off.
- Every talk slide is a copy of the pristine kit slide.
- The same record gives the same bytes.

## 2a. No slide has a registration link

Decided 2026-12-30 for the openings, 2026-12-31 for the talk slides, when the generator took the kit's "Register at" block
off. The kit of 2026-12-31 has no such block, so nothing is taken off any more and nothing looks for one.
`listing.registrationUrl` is not read by the deck and blocks no slide.

Why: the deck is what is on screen in the room, and everyone looking at it has already registered. A link burned into an
image cannot be corrected later; the text of a post can. The opening is also the image of the announcement post, where the
link belongs in the text and the address is what a reader wants first: it is under the venue's name.

- Two lines at most, broken only at spaces (a renderer would break a postcode at its hyphen).
- No address yet, or one that does not fit: the kit's "Address" shows there and the slide is blocked.

## 3. What fits is measured

Widths come from the fonts embedded in the kit, `cmap` and `hmtx`, not from a character count. A talk title is in
capitals at 144 pt in a box of 565 pt and three lines; the break with the fewest lines, then the most even, is taken. If none
fits there is no slide, and a short **display title** is asked for (`speakers[].displayTitle`, `displayTitle` for the
event). `title` stays what the post and the listing use. Nothing is shrunk or cut. The date line, venue, address,
names, roles and companies are measured too: one that does not fit is reported, and the kit's text stays. A letter the
font lacks is reported the same way.

## 4. Images

LibreOffice renders them, and only while it is proven to draw the kit's fonts: known strings in each family are rendered
and their width compared with the metrics, within 1%, and a font that does not exist must fail the same test. No proof,
no images. The kit's embedded fonts are used; none has to be installed. Three things the proof found:

- Condensed One is set bold and has no bold file, so the outline is thickened, by 1/25 of the size. Advances do not
  change; the proof allows for exactly that.
- PowerPoint embeds a font under the name the slides use, whatever name is inside the file; LibreOffice goes by the one
  inside, does not find it, and draws Bold. So it is given a temporary copy of the deck in which the two agree. The deck
  itself is not changed.
- Lexend Deca Light is drawn as Lexend Deca Regular. The kit sets only one space in it, so it is left out of the proof.

## 4a. When they are drawn

Decided 2026-12-31: not by a build, and not at night. They were, and a slide edited at 09:00 was published at 11:00 as it had been
at 07:00, with nothing to say so. An image is drawn when a post is made, from the deck as it is then.

- They are kept outside the event's folder, under `private/deck/slides/`, by the deck's checksum. An image can then not outlive its deck.
- The state of a build has its slides: name, whether something was missing, and the words on each. In an edited deck a slide is
  found again by the words only it had, at least half of them. Not by its id or its place: LibreOffice numbers the ids again
  when it saves, and a slide can be moved.
- What is missing is known from the record, not from the picture, so an edited slide stays `NOT-READY` if it was. If one that was is not
  found again, no unrecognised slide is ready.
- The state also has what each slide prints of the record. A slide is not ready once the record says otherwise, or a speaker on it is not
  confirmed any more, whatever the hour of the build. In a deck edited by hand the words on the slide decide whether the new value is
  there; a picture cannot be asked (docs/outputs.md, "A slide that shows what the record no longer says").
- Only the fonts inside the deck are drawn with. A deck saved without them is refused.
- The handover records the deck's checksum, its modification time, and whether it was as built (docs/outputs.md, "Where an image came from").

## 5. Talks and their order

Talk n is the n-th `speaker` segment of `runOfShow`, a declined speaker's not counting. The number picks the
set, and how many give the talk picks the slide in it: see 5b. No ordering field was added, and talks are never grouped by title.

A segment holds everyone who gives the talk: `speakerId`, then `coSpeakerIds` in order, which is their order on the slide
(up to four). One of them declining leaves the talk to the others; all declining takes its number away. A segment with no
speaker is a talk still to be given, and keeps its number. The title is on any one of them; two different titles are asked
about. The slide waits for all of them to be confirmed.

A note gives a talk: **"talk 2, speakers Ana Ferreira and Bea Two"**. It is read in code, not by the model. Each speaker
is a line to tick. Talk 2 before talk 1 exists makes talk 1 with no speaker. Someone on another talk moves. Such a segment
has no `runBy` until one is assigned, which `missing` says.

Giving a talk confirms nobody. The bot says so with the proposal and again when it is written: who on that talk is still
unconfirmed, and that its slide will not be built until they are. A `host_talk` has no title on the record and gets no slide.

## 5b. Which talk slide, and the tone an image lands on

Two choices, independent of each other (`SETS` in `tools/deck/deck.py`):

1. **How many speakers** picks the slide within a set: one to four. More than four is refused with the count.
2. **The talk's number** picks the set: 1 is A, 2 is B, 3 is A. A talk that is still blocked keeps its number, so while talk
   2 is not made, talks 1 and 3 follow each other in one tone.

| Set | Left, the title | Right, the speakers |
| --- | --------------- | ------------------- |
| A   | dark            | light               |
| B   | light           | dark                |

**The rule for an image that has a light and a dark version: the tone of the half it LANDS ON decides.** Not the slide's
number, and not a setting of the event: one speaker, or one company, is on the light half as talk 1 and on the dark half as
talk 2. It is easy to get wrong by looking at one deck. The table is checked against the kit as it is drawn
(`test_the_tones_are_the_kits`).

The co-host's logo uses it. On a joint event it stands at the foot of every talk slide, beside MongoDB's: the kit has no place
for it there, so the joint opening's row (MongoDB, X, the logo) is repeated at the size of the talk slide's own logo. That is
the TITLE half, so talks 1, 3, ... take `talkDark` and talks 2, 4, ... `talkLight` (5a). A photo is opaque and has one version.
The logos on the openings, whose tones do not alternate, have purposes of their own. A logo that lacks the file for its purpose blocks its slide; another purpose's is never
used, and nothing measures whether the file given suits the tone.

## 5a. The logos: the co-host's and the venue's

It belongs to the organisation, which has one per **purpose**: `logos.<purpose>`, each
`{path, addedAt, aspectRatio, original}`. A picture whose caption says "logo" is one
(`src/intake/logo.ts`, read in code). The name is matched exactly, by name or alias; if not, "is this X?" is asked, closest
first, and nothing is created: "none of them" says how to add the organisation. A caption sent as a message of its own,
or a picture with none, is answered with what to do.

The kit's place is 4.61 x 1.18 in. The logo is as large as it goes whole, at the left, centred in height. Below 1.5 : 1 the
bot says how much of the width it takes and asks for a horizontal version; it is saved as it is only when told to.
The shape is that of the PNG that goes on the slide, never of the source file.

**Vector files** (`src/events/logo-image.ts`). An SVG or a one-page PDF is drawn to a transparent sRGB PNG, 2400 px on the
long side, and kept as `original`. The renderer is macOS's own through `osascript`: AppKit for an SVG, and for a PDF the
PDFKit that receipts are read with. An EPS is refused: macOS no longer opens PostScript. The file is not trusted:

1. Before drawing, an SVG is refused for entity declarations, scripts and event handlers, `foreignObject`, and any
   reference that is not `#id` or an embedded PNG or JPEG. The DOCTYPE is taken out of what is drawn.
2. AppKit's SVG drawing runs no script, resolves no external entity and loads no reference.
3. It runs under `sandbox-exec`: no network, no file written, no user file read, no other program, an empty environment,
   20 seconds. The file goes in on stdin and the PNG comes out on stdout. There is no unconfined fallback.

AppKit ignores some CSS (`g > path`, `path.a`, `@media`, `@font-face`) and draws black instead, so an SVG that uses it is
refused, not drawn wrong. Lettering that is still text is drawn with this machine's fonts, and the bot says so.

**What it is for.** The caption says it: "Lisbon JUG logo for the main slide" (`src/intake/logo-purpose.ts`, read in code). The
purposes are one table, `LOGO_PURPOSES` in `src/domain/organisation-logo.ts`: the organiser's name for it, how a caption writes
it, and its place in the kit. A new one is a new row. Each is one place in the kit:

| Purpose     | In the organiser's words                                                | Where it goes                        |
| ----------- | ----------------------------------------------------------------------- | ------------------------------------ |
| `mainSlide` | the main slide; also "opening slide", "главный слайд", "головний слайд" | the co-host's place, joint opening   |
| `venue`     | the venue card; "X venue logo", "hosted at"                             | the HOSTED AT card, on both openings |

The co-host's place on the talk slides is 3.2 x 0.96 in, and two purposes: `talkDark` ("X logo for a dark background": light
letters) and `talkLight` ("X logo for a light background": dark letters). "Dark logo" may be either, so it is asked about.

- Whose and what for both said: saved, with no question. A square one still waits for its own.
- No purpose: "which slide is it for?", with the list. One tap.
- A purpose that is not in the table, "not for ..." or two slides at once: said back with the list and asked. Never guessed,
  no default.
- **The venue's logo is required.** The caption is "<venue> venue logo". Without it the opening is not made: the kit's card
  holds a real company's logo, which must not go out on another venue's event. It is the organisation's, so the next event
  there does not ask again. An online event has no card.
- On the card (dark) the logo is whole and centred, at most 80% each way. One with a plain background of its own colours the
  card; a transparent one is on the kit's dark, so it has to be in light letters, and the bot says so when it saves it.
- A slide whose purpose has no logo is blocked, and says which purpose. **Another purpose's logo is never used for it.**

Decided 2026-12-30, in place of a version for light and one for dark backgrounds: "dark" is both the dark version of a mark and
the version for a dark background, and that put a wrong logo on a slide. Nothing about colour is measured or asked any more. On 2026-12-31 the co-host's logo
came to the talk slides, whose tones alternate, and with it two purposes named for the background, never for the mark.

## 6. Blocked

A slide lacks two kinds of thing. Without a **need** it is not made: a date; for the opening a venue and
the venue's logo; for a talk a confirmed speaker, a place in the
run of show, a title that fits. Without the rest it is made with the kit's own text there, is reported as blocked, and
its image is named `-NOT-READY`: start and end time, address, the co-host's logo (on a talk slide, the one for its tone), a
speaker's affiliation and, once they are confirmed, photo. The kit has one logo place, so two co-hosts are blocked rather than one chosen.

`missing` shows the Event deck in parts, one per slide, by the same rule as the speaker posts.

`npm run daily` **rebuilds** every upcoming deck, without images, and reports the same lines. A missing photo is reported once per speaker, then not again until something about that slide changes (its title,
order, name or affiliation, or a photo that came and went). A question (a hand edit, two folders) is sent to Telegram once;
any other failure is a failure of the run.

## 6a. Photos

A photo comes from the organiser, through the bot, with the note about the speaker as its caption, or just "photo of
<name>" later. It is one more line of that note's proposal, written with Write to `speakers[].photo` on the event, where
`event photo` puts one. **Nothing is fetched from LinkedIn** or anywhere else: automated collection is against its terms. A
picture is a speaker's photo when its caption says so or names a stored speaker, and has no word of a receipt; with no
caption it is a receipt, as before. Until Write the file waits in `private/events/_photos/`.

## 7. Edits by hand

The SHA-256 of the deck written is kept in `private/deck/state/<eventId>.json`. If the one there is not the one written,
the run stops before writing anything, and checks again at the last moment. `--overwrite` rebuilds and first copies what
was there to `private/deck/replaced/`.

Files are written in place, never renamed over or deleted and made again, because a sync client watches the folder. What is
being written is in the state while it is: a run stopped halfway is not taken for an edit, and what it left is copied too.
