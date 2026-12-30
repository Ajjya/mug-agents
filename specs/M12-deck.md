# M12: the event deck

From the event record: `deck.pptx` and one PNG per slide. The MongoDB design kit is the source of every slide. It is
filled, not redesigned, with one deliberate exception (2a); no model is used, nothing is fetched.

## 1. The folder

`<assets root>/<YYYYMMDD> MUG - <partners> - <venue>/`, the convention the root already has. The day is the local one, the
names are the record's as it is now, and a part the record lacks is left out. It holds only what is a file: `deck.pptx`,
`slides/`, `receipts.pdf`, `expenses.xlsx`. Facts stay in the app: no post text, no brief, no "to publish" folder.

The name can change, so the folder is **found by its date prefix** and by nothing else. Two folders with one prefix: stop
and ask. When the record's names change the folder is renamed, if it still has the name the generator gave it; one named by
hand is used and left as it is.

The generator owns `deck.pptx` and the images it wrote in `slides/`, and touches nothing else. The root is `DECK_OUTPUT_DIR` (or `--out`). A root that does not exist is refused, not created: it
is a Drive that is not mounted. A place that resolves outside the root is refused.

## 2. The kit

Slides: 1 intro, 2 opening, 3 joint opening, 4/5/6 the talk in three colours, 7 closing. The deck is 1, then 2 or 3, then
one talk slide per talk, then 7. The kit is read from `DECK_KIT` and its SHA-256 must be `DECK_KIT_SHA256`: shapes and
fonts were measured on that file, so another one stops the run.

- Shapes are found by the kit's text, never by name. Only the run whose text changes is touched.
- Speaker blocks and photo places are sorted separately, top first and then left: their document orders differ.
  Unused ones are taken off.
- Every talk slide is a copy of the pristine kit slide. `mbd.link` is written `mdb.link`.
- The same record gives the same bytes.

## 2a. The one change to the kit: the opening has no registration link

Decided 2026-12-30. On both openings the "REGISTER AT" block is taken off and nothing takes its place. The venue's full
address is under the venue's name, in the kit's own line for it. (Tried in the block's place first: the end of it ran onto
the dark green panel, hard to read, and far from the venue's name.)

Why: the slide is projected in the room, where everyone has already arrived, and it is the image of the announcement post,
where the link belongs in the text and the address is what a reader wants first.

- Two lines at most, broken only at spaces (a renderer would break a postcode at its hyphen).
- No address yet, or one that does not fit: the kit's "Address" shows there and the slide is blocked.
- The talk slides keep their registration line.

## 3. What fits is measured

Widths come from the fonts embedded in the kit, `cmap` and `hmtx`, not from a character count. A talk title is in
capitals at 144 pt in a box of 565 pt and three lines; the break with the fewest lines, then the most even, is taken. If none
fits there is no slide, and a short **display title** is asked for (`speakers[].displayTitle`, `displayTitle` for the
event). `title` stays what the post and the listing use. Nothing is shrunk or cut. The date line, venue, address, link,
names, roles and companies are measured too: one that does not fit is reported, and the kit's text stays. A letter the
font lacks is reported the same way.

## 4. Images

LibreOffice renders them, and only while it is proven to draw the kit's fonts: known strings in each family are rendered
and their width compared with the metrics, within 1%, and a font that does not exist must fail the same test. No proof,
no images. The kit's embedded fonts are used; none has to be installed. Two things the proof found:

- Condensed One is set bold and has no bold file, so the outline is thickened, by 1/25 of the size. Advances do not
  change; the proof allows for exactly that.
- Lexend Deca Light is drawn as Lexend Deca Regular. The kit sets only one space in it, so it is left out of the proof.

## 5. Talks and their order

Talk n is the n-th `speaker` segment of `runOfShow`, a declined speaker's not counting. The number picks the colour: 1, 2,
3 and again. No ordering field was added, and talks are never grouped by title.

A segment holds everyone who gives the talk: `speakerId`, then `coSpeakerIds` in order, which is their order on the slide
(up to four). One of them declining leaves the talk to the others; all declining takes its number away. A segment with no
speaker is a talk still to be given, and keeps its number. The title is on any one of them; two different titles are asked
about. The slide waits for all of them to be confirmed.

A note gives a talk: **"talk 2, speakers Ana Ferreira and Bea Two"**. It is read in code, not by the model. Each speaker
is a line to tick. Talk 2 before talk 1 exists makes talk 1 with no speaker. Someone on another talk moves. Such a segment
has no `runBy` until one is assigned, which `missing` says.

Giving a talk confirms nobody. The bot says so with the proposal and again when it is written: who on that talk is still
unconfirmed, and that its slide will not be built until they are. A `host_talk` has no title on the record and gets no slide.

## 5a. The co-host's logo

It belongs to the organisation, in two versions by the background each is **for**: `logoForLight` and `logoForDark`, each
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

**Which version.** The mean luminance of the pixels that are not transparent, by their opacity: at most 0.35 proposes
"for light", at least 0.75 "for dark". Between them, or with no transparency at all, it cannot tell.

The caption can say it (`src/intake/logo-background.ts`, read in code): "for dark background", "on dark", "для тёмного
фона", "для темного тла", and the same for light. A bare "dark" is ambiguous, because brand packs use it for the ink too:
it is read as the **background**. With nothing in the caption, the file's name is a hint (`-dark`, `-light`, `-white`,
`-reverse`, `-on-dark`). A word that is part of a stored organisation's name is the name.

| Said by         | Measure agrees                | Measure cannot tell         | Measure disagrees      |
| --------------- | ----------------------------- | --------------------------- | ---------------------- |
| caption         | saved                         | saved, and said so          | asked, with both shown |
| the file's name | saved, said so                | asked, the hint's one first | asked, with both shown |
| nothing         | asked, the measured one first | asked                       |                        |

A bare word or a file name that was enough is said in the reply, with one button, for a day, that corrects it: the logo moves
to the other version and what it had replaced is put back. It is refused if a later one was saved there since. A square logo
is never saved without its own question.

Which place takes which version is a table, `LOGO_SLOTS` in `src/domain/organisation-logo.ts`, and a new place is a new
row. It has one: the co-host's logo on the joint opening takes the version for **dark** backgrounds, always. It was decided by
eye (2026-12-30) and nothing measures the background: the kit is fixed, and one with another SHA-256 stops the build, which is
when the places are looked at again. Only the other one stored: the slide is blocked on the missing one, by name. **No
version is ever derived from the other.**

## 6. Blocked

A slide lacks two kinds of thing. Without a **need** it is not made: a date; for a talk a confirmed speaker, a place in the
run of show, a title that fits. Without the rest it is made with the kit's own text there, is reported as blocked, and
its image is named `-NOT-READY`: the registration link (talk slides only), start and end time, venue, address, the co-host's logo, a
speaker's affiliation and, once they are confirmed, photo. The kit has one logo place, so two co-hosts are blocked rather than one chosen.

`missing` shows the Event deck in parts, one per slide, by the same rule as the speaker posts.

`npm run daily` **rebuilds** every upcoming deck and reports the same lines. A deck that comes out the same is not rendered
again. A missing photo is reported once per speaker, then not again until something about that slide changes (its title,
order, name or affiliation, or a photo that came and went). A question (a hand edit, two folders) is sent to Telegram once;
any other failure is a failure of the run.

## 6a. Photos

A photo comes from the organiser, through the bot, with the note about the speaker as its caption, or just "photo of
<name>" later. It is one more line of that note's proposal, written with Write to `speakers[].photo` on the event, where
`event photo` puts one. **Nothing is fetched from LinkedIn** or anywhere else: automated collection is against its terms. A
picture is a speaker's photo when its caption says so or names a stored speaker, and has no word of a receipt; with no
caption it is a receipt, as before. Until Write the file waits in `private/events/_photos/`.

## 7. Edits by hand

The SHA-256 of every file written is kept in `private/deck/state/<eventId>.json`. If a file there is not the one written,
the run stops before writing anything, and checks again at the last moment. `--overwrite` rebuilds and first copies what
was there to `private/deck/replaced/`.
