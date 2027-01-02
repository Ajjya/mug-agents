# Intake

## Telegram intake (M6)

Write a note from your phone after agreeing something with a venue, a speaker or a partner: one message, any wording.
The bot finds the event it is about, shows each fact beside the words it came from, and writes only what you confirm.
It runs on this machine with long polling (no server, no public address). Telegram keeps messages for 24 hours, so
notes written while the Mac is off are read when the bot starts; after a longer gap it says so. For a Mac that is off
longer than that (every weekend), the relay (M10, below) holds them instead.

```
npm run telegram -- whoami     # once: prints your chat id for TELEGRAM_OWNER_CHAT_ID
npm run telegram               # runs until Ctrl-C
npm run telegram -- dry "Lisbon JUG is co-hosting the February meetup"
                               # what the bot WOULD propose, from the real model and record; stores and sends nothing
```

Setup: create a bot with @BotFather, put `TELEGRAM_BOT_TOKEN` in `.env`, run `whoami`, send the bot any message, and
put the printed `TELEGRAM_OWNER_CHAT_ID` in `.env`. Only that chat is answered; anything else is ignored silently.

- **Which event**, in code: an alias or the title in the note, the note's date being the event's day, a name the event
  knows (venue, co-host, speaker), or a name from the note in the event's own notes. One clear match is proposed
  against, with the reason shown; a tie or nothing gives buttons, including **New event**. A new event's title is typed
  as a reply and is **published** (the Luma name and the brief's heading).
- **Facts, not prose:** date, start and end time, city, venue (an organisation), its address and contact person,
  online, capacity, a stored co-host, food provided, a speaker (added to the event, confirmed through the speakers
  pipeline's own transitions), their talk length, language and title, their role and company, and any email address or phone number in the note.
  Abstracts, bios and listing text are never taken from a note: they come from the speaker's own words (`event intake`).
- **A talk in prose** (`src/intake/note/talk-facts.ts`): "talk 1 is <title>, by <name>, <role> at <company>", "talk 2:
  <title>, <name> (<role>, <company>)", a title in quotes, "the title of <name>'s talk is ...", "<name> from <company>", a
  role alone. Role and company are kept as "Role at Company", which the deck splits; one alone is kept as it is and stands
  on the role's line. **Asked:** "speaking about X" (the title, or only the topic), a word after a name and a comma (a
  company, or a second speaker), a pair where neither or both look like a role. **Not taken, and said:** a title in a note
  about two talks, a title with no speaker to put it on. A title's words are read as nothing else: not as a person, nor as
  "not" or "joins". A shared talk has one title, on whichever of its speakers holds it, else on the
  first; the proposal names them all. A name nobody called a speaker ("talk 2: Fast Indexes, Ana Two", when the model
  missed the title) is asked: a speaker, or not a person.
- **What nothing read is said back** (`src/intake/note/unread.ts`), over the whole note: two or more unread words in a row,
  in capitals or not. A run ends where something was read and at the end of a sentence; grammar, words that introduce a
  value ("Event will start") and closing words ("all agreed", "thanks") do not count at its ends. What stands before "by
  <name>" is said even when it is one word. **Not caught:** any other single word, such as a company alone after a name.
- **The verbatim rule is on the span.** Each proposed field shows the part of your note it came from, and that span
  must be in the note exactly as written or the field is dropped. The stored value is derived from the span in code
  ("23 Feb" -> 2027-02-23, "50 people" -> 50); day/month numbers ("23/02") and a bare "6:30" are refused, never
  guessed.
- **Questions, only for what the note leaves open, one at a time, each one tap.** Never about something the note or
  the record already says. A month alone points at an event ("February -> Vector search in production, 23 February,
  the only upcoming February event. Yes / No"); a tie, or nothing, asks about one event at a time, then offers New
  event. A span that reads two ways is proposed one way ("6:30 -> 18:30? Yes / 06:30"; "03/04" day first). An
  organisation that is not stored: "Add it?", then its kind, and it is created only on Write. A list that already
  holds others (co-hosts, talks, one person's email or phone): "joins or replaces?", unless the note says ("also",
  "instead"). A word that is only part of a name ("Lisbon" in "Lisbon JUG") is not taken as a value of its own.
- **Confirming:** tap each number, then **Write**. A field that replaces a value says what it replaces. A proposal is
  never written over a record that changed since it was shown, and a note's buttons work for a day.
- "close the 4 November event" is not a note: it [closes the event](daily.md#closing-an-event) at once.
- `/events` lists upcoming events, `/missing <n>` shows one's blocked / ready / done report, `/cancel` stops waiting
  for a title.
- **Organisations have aliases**, under the event alias conflict rule (never another organisation's name or alias)
  with their own minimum of 5 characters (an event alias needs 8: it is matched across every mail subject): `npm run events -- organisation-identify <orgId> --alias "Lisbon JUG"`. A name is matched against
  the stored name and every alias, accents and case ignored, by the Telegram intake, `event import`, `event venue` and
  `event intake`. `npm run events -- organisations` lists them.
- **Notes lines:** when a note links a venue or a co-host that the event's notes held as free text ("Co-host: Lisbon
  JUG"), removing that line is offered as its own field. Other lines stay.
- **No transaction:** the database is a standalone server, so a new organisation or speaker is created before the
  event is updated. If the event update then fails, the bot names every write already made, with ids, and leaves them.
  `npm run events -- unreferenced` lists organisations and speakers no event refers to, the way `expense list` lists
  orphan receipts, and the [staged files](#staged-files-in-transit-and-retention).

## The local page (M7)

`npm run start:build` serves the event record at **http://127.0.0.1:3000**, on this machine only (to keep it running,
see [Left running](daily.md#left-running-launchd-and-one-status-command)): the app listens on 127.0.0.1 and nowhere else
(checked at startup), refuses any other Host name (DNS rebinding), and accepts a write only from the page itself, as
JSON (a chat that calls the [one route](outputs.md#from-produced-to-published) open to it sends the page's `Origin`). Screens: events (past and future, readiness in one line), one event (every value beside
where it came from: a note, a mail, a receipt, a command you typed, an imported line; a value with **no recorded
source** is outlined and says so), readiness by consumer, expenses (each receipt opens in place; orphans listed),
notes and proposals in time order, and a chat.

- **One pipeline, two surfaces.** The note pipeline is the intake service (`src/intake/`). Telegram and the page are
  transports over it: the same proposals, the same words, the same buttons. A note sent from the phone can be
  confirmed on the laptop and the reverse; what is settled on one is gone from the other (the bot redraws its message
  within seconds). Pending state is in MongoDB (`proposals`), so it survives restarting either process, and the page
  works whether or not the bot runs.
- **Receipts** sent to the bot (a photo or a file) or dropped into the chat are read by the same receipt pipeline,
  matched to the event whose day is their date (otherwise asked, nearest event first), and written as an expense line
  once confirmed. Sending a receipt as a file keeps its quality.

## Staged files: in transit, and retention

A file sent to the bot or the page waits in a staging folder until its proposal is answered. It is **a copy in transit,
not a fact**: the second exception to the no-delete rule, for the same reason as [checkpoints](agents.md#checkpoints-operational-data-and-retention). One difference: MongoDB
removes a checkpoint, and here our own code removes a file you sent. It does so in one module, `src/events/staging.ts`,
and `test/unit/no-delete.test.ts` fails if `src/` removes a file anywhere it does not list.

| Kind            | Staged in                          | Never written: kept                                        |
| --------------- | ---------------------------------- | ---------------------------------------------------------- |
| Receipt         | `private/events/_inbox/`           | always                                                     |
| Speaker's photo | `private/events/_photos/`          | 30 days after its proposal could last use it, then removed |
| Logo            | `private/organisations/_incoming/` | 30 days after its proposal could last use it, then removed |

- **Written: the file moves** to where the record keeps it, so nothing is left to clean up. If the record is then not
  written, it moves back. A photo left out of a note that was written stays staged: it is the only copy.
- **Never written:** the 30 days run from when the proposal was settled, or, if it was never answered, from when its
  buttons stopped working (a day after it arrived). A paused thread keeps its checkpoints because it can still resume;
  a proposal past its day cannot, and asks for the file again.
- **Receipts are exempt because an expense line needs its receipt**, not because the file may be the only copy (a till
  photo is also in your camera roll, a PDF also in your mail). The expense report is refused when a row has neither its
  receipt nor a recorded reason, so these files carry a guarantee the system makes, and age never removes them. See
  [what the expense report guarantees](record.md#what-the-expense-report-guarantees-today).
- **A second copy goes at once:** a staged photo or logo whose proposal was written, and whose stored copy is
  byte-identical, is removed by the next run. Only files staged before they were moved on Write are in that state.
- **The daily run removes what is due** and says what in its report; `npm run events -- staging-sweep` does the same
  step now. `npm run events -- unreferenced` lists every staged file, why it is there and when it goes.
- **Every removal is logged** in `private/staging-removed.jsonl`, before the file goes. A proposal still names its file
  afterwards, and whatever reads that path says "removed on <date> by the staging policy", or that the policy did not
  remove it.

## A relay for weekends: Telegram through Cloudflare (M10)

The Mac is off from Friday evening to Monday; Telegram keeps an update for 24 hours. A Cloudflare Worker
(`relay/`) receives the webhook and one Durable Object holds every update until the Mac takes it, pushing it over a
WebSocket as it arrives (buttons stay instant); it polls every 60 s only while the socket is down. The Worker is dumb: it
checks a secret, stores raw bytes, rings the Mac, deletes what the Mac acknowledges. It never holds the bot token.

```bash
npm run telegram -- relay status   # which way updates come, Telegram's delivery errors, what the relay holds
npm run telegram -- relay on       # webhook to the relay; refuses if the relay does not answer with your token
npm run telegram -- relay off      # back to long polling in one command: deleteWebhook, drain, same cursor
```

The relay keeps at most 2,000 updates (512 MB at the very worst, under the Free plan's smallest storage limit); past
that it drops the oldest and counts them, and the bot tells you in Telegram, plainly, which window of notes was lost.

It is a switch: while the webhook is set, long polling does not work, and a relay that is down for more than a day
loses notes as before (the bot tells you once a day when Telegram cannot deliver). Message content rests on your
Cloudflare account as well as Telegram's; the record and its bank-details guard are unchanged. Setup, secrets and how
to tell it is receiving: `specs/M10-telegram-relay.md`.
