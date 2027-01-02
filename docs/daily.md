# The daily run

## Mail proposes, once a day (M9)

Mail is a third producer into the same queue as notes and receipts: proposals from mail appear in Telegram and on the
page with the same buttons. A fact from a mail linked to an event is offered **only where an output waits on it**
(the activation form, the listing, the posts, the deck, the MC script), on one proposal per event, with the sender,
the date and the sentence. Write writes what is ticked and **declines the rest**: a declined value is never offered
again. A value next to "no longer", "unable", "won't"… is asked first, as in a note. Machine notices, Slack relays and
mail about events that have passed are not read. Spec: `specs/M9-mail-producer.md`.

```bash
npm run mail -- report --include-past   # what it WOULD propose; stores nothing (private/daily/mail-<day>.md)
npm run mail -- enable                  # after reading the report
npm run daily                           # poll, relink, the mail pass, a report in private/daily/<day>.md
npm run daily -- install --at 07:00     # launchd on this Mac: the daily run, the bot and the page kept running
npm run daily -- digest on              # also a digest of each run to Telegram; `digest off` stops it
```

**What still waits for your answer is asked again each morning**, whole and with its buttons; the old message says it
moved. Once a day, however often the run is started. That is any open proposal with something to answer: facts from
mail until the event has passed, a note, a receipt or a logo for the day it stays open. A value already on the record
waits for nothing: the report lists it as `Recorded, nothing to do`, apart from what is `Missing`.

The daily run is otherwise silent when there is nothing. It writes to Telegram only to say it failed, or that **no mail has
arrived for more than `MAIL_STALE_DAYS` (10) days**, once a day each: the inbox poll once stopped for three weeks and
nothing noticed. That notice says whether the poll itself worked; if it did, look at the Gmail filter that applies the
label, because unlabelled mail is never seen. When the inbox poll has not completed in 3 runs running, the
notice, the report and the digest say **MAIL IS NOT BEING READ**, for how many runs and since when, and
`npm run status` marks Daily ✗ with it. The report always says whether the poll stored mail, had nothing new or did
not finish. A failure is told even when Mongo is down: the run's outcome is recorded in
`private/daily/state.json` and `runs.log`, and the notice goes out with the token from `.env`, before and without any
database. A missed 07:00 (the Mac asleep) runs on wake; a Mac that was off runs it at login (`--if-due`). Either way it first
waits until the Mac has been awake for a minute: a sleeping Mac wakes in the background for seconds at a time, too
short to read mail in. `MAIL_ITEMS_PER_EVENT_PER_RUN` (5) caps what one run adds to an event; the rest waits for the next.

The digest (the `daily.digest` setting, off until `digest on`) is three or four lines of counts per run (new mail,
tasks raised, how many linked to events, how long since mail last arrived, and proposals made), then your list. Never the
report, which stays in `private/daily/`. A failure heads it in capitals (and the supervisor still tells it); stale mail is
its loud line, which then counts as that day's stale notice.

### Your list

The report opens with it, and the digest ends with it (`src/events/work-list.ts`):

```
23 February, in 7 weeks
Can be done now
  • activation form: by hand, from npm run event -- show; submitted 8 weeks ahead; the event is in 7 weeks
  • Luma page: in a chat (new)
  • announcement: in a chat; its registration link comes from the Luma page
  • MC script: in a chat
Waiting on you
  • a photo: 1 output behind this
Waiting on the event
  • thank-you post, closing form, expense report

4 November
Can be done now
  • thank-you post: in a chat
Waiting on you
  • the outcome: 1 output behind this
```

- **Can be done now**: what is ready, with how it is made (in a chat, by hand), and what is written and not
  out. Not the deck or a ready expense report: the run makes them. A report that is made is here, to attach.
- **Waiting on you**: one line per missing thing, with how many outputs are behind it. `event -- missing` has the detail.
- **Waiting on the event**: the thank-you post, the closing form and the expense report, until the day.
- **Ready, and nothing produces it yet** (no output today): its facts are all there, and no command or chat makes it. It is said, and never
  offered as something to do; while it is blocked, nothing is asked of you for its sake (`event -- missing` still says
  what it lacks). How each output is made is one table, `MADE`: a new output has to be in it.
- **It is complete, and `(new)` marks what was not on it on the last earlier day** a run was made, so a second run by hand
  keeps the marks. The very first list has none. They are kept in `private/daily/state.json`, as ids.
- **It never judges.** A line that has been there a week looks like any other. Events that are over stay, at the bottom,
  by their date, until you [close](#closing-an-event) them. The one lead time in it, the activation form's 8 weeks, is MongoDB's rule.

### Closing an event

An event that happened, and that you are done with, is closed from the bot, in one sentence (`src/events/closing.ts`):

```
close the 4 November event      # or: close 19 March, close November, close <its title>
open the 4 November event       # the way back
```

It is done at once, with no buttons, and the answer names the event and gives the sentence that undoes it. The event leaves
your list, and the run makes no expense report for it. `event -- missing`, `event -- show` and the page say that it is closed.

- **Nothing is deleted.** One date, `closedAt`, is put on the event; opening takes it off. Both are in the ledger.
- **It is not a phase, and not `cancelled`.** A phase says what became of the event, and closed says that you want to be asked
  nothing more. The phase stays as it was, so opening has nothing to restore.
- **Only an event that is over** can be closed, from the day after it. One that will not happen is cancelled:
  `npm run events -- cancel <id> --reason "..."`.
- **What comes late is kept.** A receipt is matched by its day as ever, and a note that names the event by its day, title or
  alias is asked about. Both show "closed" beside the event before you confirm, and both say, once written, that it stays closed.
  A venue or a speaker alone does not point a note at a closed event: the next one may share them. A post you say is published is
  recorded, when you say it to the bot or with `event -- produced`; the chat's `/published` route refuses it, also for a text that
  waited. What is refused to everyone is a new text or expense report made for it: open it first.
- **Anything more than a verb and an event is a note**: "open the doors at 18:00" closes and opens nothing. A day that fits
  several events is asked about, and nothing is written.

**A proposal quotes; a notice carries nothing.** A proposal shows the words it was read from, or you would confirm blind.
What the bot sends unasked carries no title, name, address or link: the list names events by date, a failure names the
steps that failed (the error is in `private/daily/runs.log`), and a deck that needs your answer says only that there is a
question in the day's report. What you ask the bot for (`/missing`, `/events`) is an answer, not a notice.

### The expense report

From the morning after an event, the run makes its [expense report](outputs.md#the-expense-report)
(`src/events/expense-daily.ts`), with the command's own code and checks. Under "Expense reports" the day's report says one of two things:

```
Expense report: produced — 2 files waiting to attach
  <path to the xlsx>
  <path to the PDF>
  4 rows, 120.00 EUR. Once attached: npm run event -- produced <id> --what expense_report

Expense report: not produced
  • row 3: SAMPLE MERCADO 12.30 EUR, 2027-03-04 — no receipt, and no reason recorded
  Row 3, if there is no receipt to be had, say why, ...: npm run event -- expense <id> set --at 3 ...
```

- **Once, not every morning.** A report keeps the rows it was made from (`shown`), and readiness compares them with the
  record, as it does for a post that waits. No difference, and nothing is written. A receipt, an edited row or a recorded
  reason is a difference, and it is made again, beside the earlier files. Your name, phone, address and signature are not
  compared: after changing one, run `produce`.
- **Recorded as done, it is never made again here**, whatever arrives. If the record then changes, the report says so, with
  the files you attached.
- **Said beside the files**, every morning they wait, because no check refuses it: a receipt sent to the bot and not answered, a
  receipts draft not accepted, a row read by OCR or otherwise flagged, a cell left blank for want of a setting, a report made more than once.
- **The record is read again just before the files are stored.** If it cannot be read, or you recorded the report as done or closed
  the event while this one was being made, nothing is stored. If the write after that fails, the files stay and the day's report names them:
  nothing here deletes a file.
- **What is written unasked**: the two files, with your signature and that day's date; and, if you put a new signature image
  in `private/`, its conversion (the original is kept).
- **The list, and so Telegram, has no merchant, amount or path**: "expense report: not produced, 1 thing to put right".
- A refusal is not a failed run. A report that could not be made for another reason (a full disk) is.

## Left running: launchd, and one status command

`npm run daily -- install` installs three launchd jobs for your user, so turning the Mac on (and logging in) is all
there is to do:

| Job                         | What                                 | How                                                     | Log                          |
| --------------------------- | ------------------------------------ | ------------------------------------------------------- | ---------------------------- |
| `local.mug-agents.daily`    | the daily run                        | at `--at` (07:00), and at login if none succeeded today | `private/daily/launchd.log`  |
| `local.mug-agents.telegram` | the bot                              | kept running (`--no-bot` leaves it out)                 | `private/daily/telegram.log` |
| `local.mug-agents.web`      | the page, on 127.0.0.1 (`PORT`) only | kept running (`--no-web` leaves it out)                 | `private/daily/web.log`      |

A job left out by `--no-bot` or `--no-web` is removed if it was installed; `uninstall` removes all three. The jobs run
the compiled code in `dist-scripts/`, which every `npm run` script command rebuilds; the bot and the page keep the code
they started with, so after a change run `install` again to restart them. Stop a bot or a page you started by hand
before installing: two bots would both take updates, and the page's job cannot have port 3000 while another holds it.

```bash
npm run status
```

```
✓ MongoDB   up
✓ The page  up at http://127.0.0.1:3000, started by launchd (pid 811, 14 Dec 08:55)
✓ The bot   running, started by launchd (pid 812, 14 Dec 08:55)
✓ launchd   daily loaded · bot running · web running
✓ Relay     in use; answers, holds 0
✓ Daily     last ran today 07:00, ok
✓ Mail      last arrived 1 day ago (15 Dec 18:33)

All up.
```

One line each, nothing written, exit 1 when a line is ✗. It needs no database to run: MongoDB down is one of the
lines. The page and the bot say whose they are: started by launchd, or `started outside launchd` (a terminal, a script,
an agent), with the pid and the start time. Every one running is listed, and two at once is a ✗. The detail is elsewhere: `npm run telegram -- relay status`, the logs and `private/daily/runs.log`.

**When macOS restarts (an overnight update).** Everything here, MongoDB included (`brew services`), is a LaunchAgent:
it starts when you log in, not when the Mac boots. An update you approved with "Update Tonight" normally logs you back
in after the restart, and then: MongoDB starts; the bot and the page start, and if MongoDB is not answering yet they
exit and launchd starts them again a minute later; a minute after login the daily run runs if none has succeeded
today, so a restart at 03:00 makes 03:00 that day's run and 07:00 then does nothing. If the Mac stops at the login
window instead (FileVault, or an update that did not log you back in), nothing runs until you log in: the relay holds
Telegram's updates meanwhile, and the daily run catches up at login. Processes started by hand in a terminal are gone.
