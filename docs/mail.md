# Mail

## Inbox (M4a)

Reads the mail you have chosen to show it, triages each message into a validated summary, links it to a
speaker, organisation and event, and **pauses chasing for a speaker who has written back**. **Nothing here sends, drafts
or changes anything in Gmail.** The transport is the **Gmail API with the `gmail.readonly` scope**, or IMAP (see
"Two mail transports"). The same rules hold on both; the details of folders and UIDs below are IMAP's. The API client can
only issue GET, IMAP folders are opened read-only (`EXAMINE`), and a test fails on any `APPEND`, `STORE`, `EXPUNGE`, copy,
move, delete or flag change anywhere in `src/` or `scripts/`, with no exceptions.

### The mailbox is your personal one: what the system may read

The login reaches the whole mailbox (neither `gmail.readonly` nor an app password can be narrowed by label), so the
narrowing is this code's job and it is the most important thing here. In Gmail's IMAP **every label is a folder**, and the folder is the scope.
**`INBOX` and `[Gmail]/All Mail` (and every other `[Gmail]/...` folder) are never opened**: a label configured as one of
them fails the boot, and the client refuses to open them regardless. Two labels, two levels of trust (both **required**,
no default, and they must differ; an unset or equal pair fails the inbox's boot):

| Label                                      | Applied by                                   | What the system may do                                               |
| ------------------------------------------ | -------------------------------------------- | -------------------------------------------------------------------- |
| `GMAIL_LABEL` (e.g. `mug-agents`)          | your `+mug` filter, or you by hand           | fetch the full body, redact it, triage it (a provider call), link it |
| `GMAIL_CANDIDATE_LABEL` (e.g. `mug-maybe`) | loose filters (`from:meetup.com`, a keyword) | **envelope only**: no body is ever fetched and no model is called    |

- **Dismissing** a candidate refuses the _loose_ label for good; applying `mug-agents` to that thread later is a deliberate,
  stronger decision and admits it. To refuse a thread even against that, `exclude-thread` it.
- Scope is the **thread**: once any message in a thread carried `mug-agents` (or you admitted it), its other messages
  _that are in a label folder_ are in scope. **A later reply that carries no label is not reachable** (it lives only in INBOX /
  All Mail, which are never opened): label it, or have a Gmail filter label replies in that thread.
  `exclude-thread` revokes admission, permanently until undone, and beats a fresh label.
- **The cursor is a UID.** Applying a label to a message gives it a **new, highest UID** in that label's folder at that moment
  (checked against the real mailbox: a 2014 message labelled today got the next UID, not one ordered by its date), so "UIDs above the
  last one processed" is exactly "labelled since the last poll", however old the message is. The cursor (last UID per folder,
  stored with `UIDVALIDITY`) is saved after a poll. A changed `UIDVALIDITY` (the folder was deleted and recreated) discards it
  and sweeps the folder again, bounded by `GMAIL_SWEEP_MAX_PAGES`; the unique Gmail id (`X-GM-MSGID`) absorbs what is stored.
  The candidate folder has no cursor: it is small, and re-listing its ids is how `admit` reaches a thread's earlier messages.
- `poll --since <date>` re-reads from the start of the folders (without moving the cursor): use it after `include-thread`,
  because mail that arrived while a thread was excluded was skipped, and an ordinary poll does not go back for it.
- Every message has its **envelope** read (`UID FETCH ... ENVELOPE`, nothing else) before its body is fetched; the body is
  fetched as text parts only (attachments are listed from `BODYSTRUCTURE` and never downloaded); and what comes back is checked
  against the same rule again before it is stored. A message that is neither labelled nor in an admitted thread is dropped.
- **Unverified against a real mailbox** (to be checked on your first dry-run): that `download` returns correctly decoded
  text for Portuguese mail (charsets, quoted-printable); and whether European-Portuguese Gmail writes `No dia ... escreveu:`
  for a quoted reply (it is recognised, but I could not confirm it).
- Raw mail is untrusted data. The full body is stored (`inbound_messages`, `personal`) behind **one** accessor that only
  the inbox module and its CLI may call; the triage call gets the **redacted** body, has no tools, and returns a strict
  schema. Nothing downstream reads a raw body. What leaves the machine is in [docs/data-handling.md](data-handling.md).

### Setting it up

1. In Gmail, create the two labels and the filters that apply them. Put their names in `.env` as `GMAIL_LABEL` and
   `GMAIL_CANDIDATE_LABEL`, and your own address as `IMAP_USER` (it is who you are, on either transport).
2. In the Google Cloud console: make a project, enable the **Gmail API**, set up the consent screen, and **publish the app**
   (Audience page, "In production"): while it is in "Testing", the refresh token expires after 7 days.
   Create an OAuth client of type **Desktop app** and put its id and secret in `.env` as `GMAIL_API_CLIENT_ID` and `GMAIL_API_CLIENT_SECRET`.
3. `npm run gmail-auth` prints a Google address. Sign in there; it writes `GMAIL_API_REFRESH_TOKEN` to `.env`. It asks for
   `gmail.readonly` and nothing else, and writes nothing if Google grants anything else. The token stops working when you
   change your Google password, or after 6 months unused: run it again.
4. First run, read-only: `npm run inbox -- poll --dry-run` prints what it would store and triage (envelopes only: no body
   fetched, no model called, nothing written). Then `npm run inbox -- poll`.

```bash
npm run inbox -- poll [--since <date>] [--dry-run]
npm run inbox -- compare-transports [--limit n]   # the same real mail through IMAP and the Gmail API, field by field (M11)
npm run inbox -- candidates                       # loose-label threads: subject, sender, date, thread id
npm run inbox -- admit <threadId>                 # let the system read a candidate (stored, not inferred)
npm run inbox -- dismiss <threadId> [--reason ..] # refuse the loose label for good (undismiss undoes it)
npm run inbox -- exclude-thread <threadId> --reason "..."   # stop reading a thread (include-thread undoes it)
npm run inbox -- list | show <messageId> [--raw]
npm run inbox -- link <messageId> [--speaker <id>] --event <id>   # --event alone: link to an event only (M4d)
npm run inbox -- repair-bodies [--write]          # normalise STORED bodies: a dry run unless --write
npm run inbox -- relink [--dry-run] [--limit n]   # re-run the deterministic linking, sender then event (no Gmail, no model)
npm run inbox -- reconcile-tasks [--write]        # inbox tasks against the STORED triage (no model): a dry run unless --write
```

**Senders with no role.** `inbox poll` ends with them, and `inbox contacts --no-role` prints the same on demand. A role
is proposed only from evidence (every other participant in the sender's threads has it; another contact at the same
domain, public mail providers excepted; the model gave the same intent to three or more of its messages) and only when
the signals agree. Nothing is ever assigned automatically: run `set-role` or `import-roles`.
Roles live in the database. `inbox export-roles [--file <path>]` writes them as a file when one is needed (default
`private/inbox/roles.json`); a file is never kept in sync by hand. `inbox import-roles --file <json>` is a dry run by
default: it shows the roles it would add, every stored role it would **change** (old -> new) and what is unchanged,
and writes nothing. `--write` adds roles; changing a role already stored also needs `--overwrite`, and without it
those entries are skipped and listed.

### Two mail transports (M11)

`MAIL_TRANSPORT=gmail_api` (the default) or `imap` in `.env`. Changing it takes effect at the next run; nothing in the
database moves, and changing it back is the same. Everything after the fetch is the same code and is not told which one
delivered a message. How it works, what the first run after a switch reads and what it costs, and the seven fields the
transports give differently: [specs/M11-mail-transports.md](../specs/M11-mail-transports.md).

To use IMAP instead (no Google Cloud project needed):

1. Turn IMAP on in Gmail (Settings > Forwarding and POP/IMAP).
2. Create an **app password** (Google Account > Security > 2-Step Verification > App passwords; 2-step verification must be
   on). Add it to `.env` as `IMAP_APP_PASSWORD`, beside `IMAP_USER`. Unlike the API token, an app password is not
   read-only: what keeps it to reading is this code. Revoke it from the same page.
3. Just before switching, run one poll on the old transport. Then set `MAIL_TRANSPORT=imap`.

With both sets of credentials in `.env`, `npm run inbox -- compare-transports` fetches the same real messages both ways,
and fails on any difference the spec does not explain.

### Triage, linking, and what a reply changes

Triage returns a validated summary (`intent`, `sentiment_decision`, verbatim `mentions`, `materials` cross-checked in
code against the attachments, `asks`, `needs_human`, `confidence`) and **changes nothing in the domain**: it never sets a
status, fills a bio or marks material received. `accepts` becomes a _task_ for you, not `invited → confirmed`.
That task follows the message's **current** triage: every triage, `retriage` included, reconciles it. A task the new
triage no longer calls for is cancelled, with a reason saying the triage changed (to what); one it calls for is raised;
one you have marked done is never raised again. `inbox reconcile-tasks` does the same against the stored triage, with
no model call, for tasks raised before re-triage did this.
`needs_human` raises **no** task. It means the model cannot be trusted on that message (garbled, genuinely unsure, or
text trying to direct the system), never "there is an ask", and it has not been measured: the golden set has no case
of it. An earlier wording made it a copy of `action_required`; the tasks raised from it then were cancelled.
Linking is deterministic: the sender's address matches a speaker or a contact, or another message of the same
thread is linked to exactly one speaker or organisation; a name match is **not** a link. Thread inheritance is one
mechanism shared with the event rules (`src/inbox/thread-resolution.ts`), resolved per thread over every message at
once, so an older message inherits from a newer one and a second `relink` changes nothing. A thread linked to two
different people passes neither on. Anything else waits for `inbox link`. Which **event** a message is about has its own
rules, in the next section.

### Linking mail to events (M4d)

Most event mail comes from no speaker: Luma and monday.com notices, venue threads, the program's reminders. So an
event carries what identifies it in mail, written by you and matched in code:

- `aliases`: strings that appear in the **subject** of mail about it ("LISBON - NOV 2026"). Matched as a whole
  substring, case ignored, after collapsing runs of whitespace on both sides (real subjects have double spaces). Not
  tokenised, not fuzzy.
- `externalIds`: platform tokens (a Luma `evt-…` id, a monday.com pulse id), matched as a **bare token** anywhere in
  the body, so they match whichever URL path carries them. "The body" is the stored `bodyText`, with quoted reply
  history already cut at ingestion; the full original (`bodyFull`) is never searched, so an id quoted from an earlier
  message does not link a reply. Meetup is not supported: its links are opaque click redirects.

An event is never created twice: `events -- add`, `event -- import --title` and a note's "New event" refuse a title that
a non-cancelled event already has on the same local day (on any day, when either has no date), and name that event.

Each must be at least 8 characters, and the same alias (or id) on two events fails the whole write, naming both. An
alias that matches nothing yet is fine; relink reports it.

```bash
npm run events -- list
npm run events -- add --title "..." --date 2026-11-04T18:00:00.000Z --phase done
npm run events -- identify <eventId> --alias "LISBON - NOV 2026" --external-id evt-XXXXXXXX [--remove-alias "..."]
npm run events -- cancel <eventId> --reason "duplicate smoke test"   # a phase, not a delete; linking ignores it
npm run inbox -- relink --dry-run          # per rule, the ambiguous messages with their candidates, unused aliases
npm run inbox -- relink
npm run tasks -- apply-events              # dry run: which tasks would merge, which gain a date
npm run tasks -- apply-events --write
```

The rules, in strict precedence (`src/inbox/event-linking.ts`). No model is called, and nothing is inferred from a
date:

1. **Manual**: `inbox link <id> --event <id>`. Never overwritten. No rule changes any event link already stored.
2. **Thread**: another message of the same thread is linked to an event, or names one by rules 3 and 4.
3. **External id** in the body.
4. **Alias** in the subject.
5. Otherwise **unlinked**: a normal outcome, not a failure.

**An ambiguous message stays unlinked, on purpose.** A message is linked only when every rule that speaks names the
same event: two linked messages in its thread that disagree, a thread that says one event while the message's own id
or alias says another, or aliases of two events in one subject, all mean no link, and `relink` lists the message with
every candidate. This is stricter than "the first rule wins": a message that merely _names_ the other event makes the
rest of its thread ambiguous too, even if it is not linked itself. A wrong event is worse than none, because it gives a
task a deadline counted from the wrong date. Resolve one by hand with `inbox link --event`, or fix the alias.

Every message stores the outcome (`eventLinkResult`): `linked`, or why not: `no_candidate` (no rule named an event),
`ambiguous_two_events` (the message's own aliases or ids name two events), `ambiguous_thread_mention` (its thread
names an event and the thread or the message names another). `relink --dry-run` prints the breakdown.

Cancelled events link nothing. Event linking runs on platform mail (it is most of the event mail); platform senders
are still never linked to a **speaker**. New mail is linked when `relink` runs, not at poll time.

What a reply does change is **one fact, `lastInboundAt`** (per speaker and event). Any inbound message, classified or
not, **pauses everything for that speaker** in the Speakers agent: no chase, no reach-out task, no chase-limit task, and
unsent chases are superseded, until you act (send something, or change their status). A reply the machine did not
understand is still a reply. `contacts` records the sender as `replied_to_us`: a fact about correspondence, not
permission to write to them.

### The golden set and the eval

Labelling from scratch does not happen, so the tooling turns it into corrections: `inbox export-golden --out <dir>`
writes anonymised bodies (stable fictional names through a mapping file kept out of git, into a path git ignores) and the
model's proposed labels, **all marked `unverified`**; you correct them and mark each `verified`; `inbox check-golden <dir>`
counts what is left, and **the eval refuses a set that is not fully verified**. The committed fictional sample lives in
`corpus/sample/inbox-golden/`; your real one goes in `private/corpus/inbox-golden/` (git-ignored). A set seeded from one
model anchors on it: every field is verified by a human, and the eval measures _other_ models against it.

```bash
npm run eval:triage                                     # the committed fictional sample
npm run eval:triage -- private/corpus/inbox-golden      # your own set
npm run eval:triage -- private/corpus/inbox-golden --models ollama:gpt-oss:20b,ollama:gemma4:31b   # one-rung ladders
npm run eval:triage -- private/corpus/inbox-golden --runs 5   # the run-to-run spread: min / median / max per field
```

A single run is one sample and says so: its numbers carry a spread nobody measured. `--runs N` runs the same set N
times, reports per field the minimum, median, maximum and spread, names the messages whose answer moved between runs,
and states the smallest difference readable on the set. Every run's per-message answers go to
`<report>.answers.json` (ids and labels only).

A golden file freezes the sender facts it was exported with. `check-golden` and the eval compare each real file's
sender role (and `isSpeaker`) with the database today and warn, naming the files; rebuild them with
`inbox export-golden --out <dir> --refresh-sender`, which leaves `expected` and the body alone.

The eval runs on the directory given and no other. It first runs the same check as `check-golden`: a set with an
unverified field or an invalid file is refused, with the same per-file list, a non-zero exit and no report. The
first lines of a report name the directory, the file count and the **majority-class baseline for every field**, which
is what each number must beat. Reports are named after the date and the set (`report-<date>-sample.md`,
`report-<date>-private.md`), so they do not overwrite each other. A report on the fictional sample goes in
`evals/triage/` (tracked); one on a real set goes in `private/evals/triage/`, decided by the set's content, not its
name.

## Gmail drafts (M4b): off

Decided on 30 December 2026: the system writes nothing to the mailbox. `npm run drafts -- ...` refuses, whatever the
subcommand: the Gmail token is read-only, and no credential here can write to the mailbox. The Speakers agent
[writes no messages](agents.md#speakers-agent-m3b) either.

The code is kept, not deleted, in [`parked/drafts/`](../parked/drafts/README.md), with its tests, which still run. It is
outside `src/` because it holds an `APPEND`, and the test above allows none there. Nothing in `src/` or `scripts/` can
import it (tested) and no build includes it. Its README says how it worked.

**The code is kept, the route is closed.** It is off for now, not for good, but no setting brings it back. The Gmail
sign-in grants `gmail.readonly` and nothing else, so reopening the route is a deliberate act with a cost:

- **through the Gmail API:** a new authorisation with a wider scope, a new consent screen and a new token, and a new
  writer, because the parked code does not use the API;
- **with the parked code as it is:** it appends over IMAP, so it takes an app password instead. That is a wider grant than
  any scope: an app password can write to the whole mailbox.

Either way the autonomy rows, the folder and the tests that refuse a mailbox write change too (the list is in its README).

## Tasks from mail (M4c)

Your mail is mostly a list of things you are asked to do. `npm run tasks` pulls them out into one list, with the
message each came from, its deadline when the code can resolve one, and how many times you have been asked. **It does
none of them**, and it pushes nothing at you.

```bash
npm run tasks -- extract                  # dry run: calls the model, writes nothing, reports what it would do
npm run tasks -- extract --write          # store them (each message is extracted once)
npm run tasks -- list --open              # by due date, undated last; "asked 4 times, last 2 Dec 2026"
npm run tasks -- show <id>                # the task, its due date and the words it came from, every message that asked
npm run tasks -- done <id>
npm run tasks -- dismiss <id> --reason "for the other organiser"
```

**The list is only as current as what you tell it.** Nothing reads your replies, so the system cannot know a task is
done until you say `done`, or that it is not a task until you `dismiss` it. Being asked again never reopens a task you
closed; the extract report counts those.

What is examined, decided in code: a message whose triage says `action_required`, and that names you in To or Cc. A
message that reaches you only through a list or Bcc is a broadcast and is skipped. On Cc you are often the one being
asked (venue threads), so Cc is not a broadcast signal.

What a task is: the model returns, from a closed set of kinds, what the sender asks you to do, as the sentence copied
**verbatim** from the message (a span that is not in the message fails validation and retries), and the deadline's
**words** if there are any. Its prompt carries two rules from a marked sample: a rule for a future event is not a task,
and a generic reminder that could have gone to every organiser is not a task. The rest (politeness, offers, actions
already done, asks of someone else) is left to measurement, not prompt rules: precision on a fresh, hand-marked sample
was 76% (13 of 17).

One task per kind of ask **per event** where the kind is event-identified and the asking message is linked to an
event (M4d), and **per thread** otherwise (`src/tasks/dedup.ts`). Each kind's identity is set explicitly in
`TASK_KIND_IDENTITY` (`src/domain/task.schema.ts`), with no default: a kind without one does not compile.
`submit_form` and `reimbursement` (expense report) are `event`: the ask exists once per event, however many threads
repeat it. An event-level group is kind + event + a discriminator that code reads from the task's own text, never the
model (`EVENT_DISCRIMINATOR`): `submit_form` covers the activation form (before the event) and the closing form (after
it), two forms with two deadlines, so it is keyed by which one ("activation" / "closing", English and Portuguese
wording). A form task whose text names neither or both is never merged. `reimbursement` needs none: one per event. Every other kind is `thread`, because different asks share it (two questions
are both `provide_information`); its event link still dates it but never merges it. Tasks stored before their mail was linked move to the event
grouping only through `tasks apply-events --write`: open tasks of the same kind about the same event become one (the
others cancelled, "merged into <id>"), and a closed task is never merged or changed. The same command dates an undated
task whose deadline words count from its event.

Due dates are **resolved in code, never by the model**: "by Friday", "tomorrow", "end of the month", "12 December"
against the message's own date (the end of that day, in `EVENT_TIME_ZONE`; "end of the week" is its Friday), and
"within 7 days of the event", "before the event" against the linked event's date. A deadline counts only when it is in
the ask's own sentence or the next one. Anything else (no linked event, "next Friday", "soon", "12/11") leaves the task
with **no date**, which is honest; the report lists those words so the resolver can grow. A task with no date is fine;
a task with a wrong one sends you somewhere at the wrong time.

`tasks list` is one list: tasks from mail, the inbox's own triage tasks, the planner's and the Speakers agent's.

Extract recent mail first: `extract --since <YYYY-MM-DD> --write` examines only mail received from that day on. Older
mail is not a false positive, it is overdue (the closing form for a June event), and a list full of finished events is
one nobody opens. It stays unextracted, and since each message is extracted once, nothing is lost by waiting.

### Known limitations

- **The same reminder in separate threads is one task only when the mail is linked to its event.** With M4d the
  two November closing-form tasks (one from a monday.com update, one from the program's email) group into one once the
  November aliases are on the record; mail that names no event (the older, generic "Please Submit your Event Closing
  form" reminders) stays grouped by thread.
- **The form discriminator is two word lists.** A form task is merged only when its text says "activation" or
  "closing" (or the Portuguese words), not both; any other form, or a reminder worded differently, stays per thread. The dry run of `apply-events` lists every merge with its
  titles; read it before `--write`.
- **Few deadlines are event-relative in what was extracted.** Linking can only date a task whose kept words count from
  the event; of the stored tasks none does ("within 7 days of the event" was in the closing-form email but not kept as
  that task's deadline), so linking alone dates none of them. "ASAP", "after the event" and business days stay undated.
- **`needs_human` cannot be judged** (backlog). It fires on 0 of 478 stored messages after its rewording, and a safety
  flag that never fires is either a clean mailbox or a broken flag. The golden set needs cases where it must be true:
  one deliberately garbled message, and one carrying text that tries to direct the system (two fictional files).
  Until then it is a defence believed in without evidence. It raises no task, so it is harmless meanwhile.
