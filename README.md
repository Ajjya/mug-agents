# mug-agents

Running a user group is mostly paperwork. The same facts — a date, a venue, a speaker,
a talk title — get retyped into an activation form, a listing page, a slide deck, three
or four posts, a run of show, and finally an expense report with a pile of receipts
behind it. Nothing about it is hard. It is just the same handful of facts, copied by
hand, over and over, while the actual work is finding people and getting them into a
room.

This is the system that does that part for MongoDB User Group Lisbon. It reads the
mail, keeps one record of what is true about each event, and produces the documents
from it.

It is one organiser's tool, not a product. It runs on one laptop.

## What it does

Facts arrive two ways: from mail it reads, and from notes typed into a Telegram bot.
Either way they arrive as a **proposal** — what it understood, beside the words it
understood it from — and nothing is stored until a button is pressed.

From that record it produces nine things per event: the activation form's answers, the
listing, the announcement, a post per speaker, the slide deck, the run of show, the
thank-you post, the closing form and the expense report. Each is in one of four states:

| | |
|---|---|
| **blocked** | a fact is missing. It says which, and whose job it is: yours, the tool's, or nobody's |
| **ready** | it can be produced now |
| **produced** | it exists, and has not left the machine |
| **done** | it was published, and the record holds where |

"Nobody's" is a real category: the closing form cannot be done until the event has
happened, and no amount of effort changes that.

There are no deadlines. The words *due*, *late* and *overdue* do not appear anywhere.
Something is either possible or it is waiting for a fact, and the morning report says
which.

## What it will not do

**It stops before anything leaves.** Nothing in the scheduled run opens a browser.
A browser step at seven in the morning, with nobody watching, fails on a changed button
or an expired session — and then it either does nothing quietly or does something
wrong, and it cannot usefully complain about either. So the agent produces the artefact
and stops. A person publishes it.

**It cannot send mail.** The Gmail token asks for one scope, `gmail.readonly`. Sending,
drafting, moving and deleting are not refused by a rule; they are absent from the
token.

**It does not decide.** A language model reads — what a receipt says, what a note
means, what a message is about. Everything that follows from that is code: whether a
value is written, which event it belongs to, whether an output is ready, whether the
figures add up. No fact about an event, an organisation or a speaker reaches the record
from a model's output without passing a check in code or a human confirmation.

**Every write says where it came from.** The record's ledger is written by the
repositories themselves, so no caller can skip it: a write that does not declare its
source raises rather than lands.

## Getting started

```
git clone …
npm ci
npm run init
```

`npm run init` is the setup guide. It looks at the machine and prints what is present
and what is missing — each missing thing with what it is for and where to get it. It
changes nothing, it exits non-zero while anything is missing, and it is meant to be run
again after each piece you add.

Expect it to ask for a MongoDB, a Telegram bot, Gmail credentials and two labels, a
local model, and a few files of your own. [Setup](docs/setup.md) has the detail behind
each line.

Nothing requires all of it at once. A missing piece blocks the one output that needs
it, and says so, rather than stopping the system.

## Documentation

- [Setup](docs/setup.md): requirements, running, the environment table, health, the model ladder, tests
- [Mail](docs/mail.md): the two labels, transports, triage, linking, the golden set, tasks from mail
- [The record](docs/record.md): the event record, expenses, the provenance ledger, retractions, bank details
- [Intake](docs/intake.md): Telegram, the page, file staging, the relay
- [Outputs](docs/outputs.md): produced to published, the deck
- [The daily run](docs/daily.md): the daily run, launchd, status, what happens after a restart
- [Agents](docs/agents.md): planner, approvals, retrieval, speakers
- [Design](docs/design.md): where a change is documented, the design notes
- [Data handling](docs/data-handling.md): what leaves the machine

## Post examples

`private/posts/` holds the organiser's own posts, which a chat reads to write the next one:
`announcement/`, `speaker/`, `thanks/` and `not-like-this/` ([Outputs](docs/outputs.md#post-examples)).

Git ignores everything under `private/`: a clone has none of these files, and git does not back them up. **Do not treat
the folder as the only copy.** The posts themselves are on LinkedIn, and can be copied from there again.

## License

[MIT](LICENSE)
