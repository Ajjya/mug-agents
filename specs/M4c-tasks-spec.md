# M4c — Tasks from mail (spec for Claude Code)

Project: **mug-agents**. Milestone: **M4c**.
Depends on M0–M4b merged.

---

## 1. Goal

My mail is a task inbox, not a question inbox. The archive settled that: of 134
distinct `asks` across the stored messages, 133 are things I am asked to **do** —
submit a form, make an event public, confirm a time, claim swag, redo a
reimbursement sheet. Many carry a deadline. They are scattered over a year of mail
and I keep them in my head.

This milestone pulls them out and keeps them in one list, with their dates, their
source message, and how many times I have been asked.

It does not do any of them.

## 2. Out of scope

Doing a task, of any kind. Filling a form, scheduling a meeting, replying,
drafting a reply — M4b moves text, M4c moves nothing. Calendar access. Reminders,
notifications, anything that pushes at me. Any new Gmail write.

## 3. Design rules

1. **`action_required` is the gate.** Only a message whose triage says
   `action_required` is true is examined for tasks. That signal is measured
   (77%, baseline 50%); do not add a second, unmeasured gate beside it.
2. **The model extracts, the code decides.** The model reads a message and returns
   what it was asked to do, as text, and the date expression if one is present
   ("by Friday", "within 7 days of the event"). **Resolving that expression to a
   date is code**, against the message's own date and the linked event's dates. A
   model must never return a date.
3. **A task has a source.** Every task carries the message it came from and the
   verbatim span that produced it. A task whose text is not a near-verbatim span of
   the message is a fabrication and must fail validation, the same substring check
   the triage `mentions` already uses.
4. **Nothing is deleted.** A task that is done or no longer applies gets a status,
   as everywhere else in this project.
5. **The list is only as current as what I tell it.** Nothing reads my replies, so
   the system cannot know a task is done. Say so in the README, as the Speakers
   agent already does.
6. Autonomy: `create_task -> auto`, unchanged from M2.

## 4. The hard part: noise, and how it is measured

142 asks exist across the archive. A list of 142 items, most of them "let me know
if you have any questions", is worse than no list at all — I would stop opening it
in a week.

So **precision is the milestone**, not recall. A task I did not need costs me more
than a task you missed, because I still read the mail.

These are not tasks, and the extraction must reject them:

- politeness: "let me know if you have questions", "keep posted", "try now",
  "follow up", "assist moving forward"
- things addressed to someone else in a thread I am copied on
- an action already completed in the same message ("I distributed the
  certificates")
- an offer rather than a request ("I could share a few pictures as well")
- anything in quoted history rather than the newest message

**Before building the full pipeline, measure it.** Take 20 messages with
`action_required` true, extract tasks, and show me the result as a list I can mark
"real" or "noise", one per line, in a git-ignored file under `private/`. Report
precision from my marks. If precision is below roughly 70%, stop and tell me what
the false positives have in common rather than building the CLI on top of it.

This is the same discipline the triage went through, and it is why the triage
numbers mean anything.

## 5. Deduplication — the feature that makes the list usable

I was asked to submit the Closing Form in at least ten separate messages. That is
one task and nine reminders, and a list that shows ten rows is the failure mode
from §4 in another form.

A task is the same task when it is the same **kind of ask** about the same
**event** (or no event). Two messages asking me to submit the closing form for the
November meetup are one task.

The grouping key is code, derived from a small closed set of task kinds the model
chooses from — not free text, which cannot be grouped:

```
submit_form, publish_or_edit_event_page, confirm_meeting_time,
provide_speaker_material, provide_information, logistics_response,
account_or_access, swag_or_shipment, reimbursement, other
```

The list then shows one row per task with **how many times I have been asked and
when I was last asked**. "Closing Form — asked 4 times, last 2 December" is the row
that actually tells me something.

`other` is allowed and expected. Report how many land there; a large `other` means
the set is wrong and I would rather see that than have it hidden.

## 6. Dates

The model returns the date expression as it appears, verbatim, or nothing. Code
resolves it:

- "by Friday", "by the end of this week" → against the message's own date
- "within 7 days of the event", "before the event", "by mid-December" → against the
  linked event's date
- no expression, or an expression that cannot be resolved → the task has no due
  date, which is an honest state and not an error

Never guess a date. A task with no date is fine; a task with a wrong date sends me
somewhere at the wrong time.

Report, per run, how many tasks got a date, how many had an expression that could
not be resolved, and what those expressions were. The unresolved list is how the
resolver grows.

## 7. Storage

Extend the existing `tasks` collection (M1) rather than adding one:

- `kind` from §5's closed set
- `title` — the near-verbatim span
- `sourceMessageIds` — every message that asked, newest first
- `askedCount`, `lastAskedAt`
- `eventId?`
- `dueAt?`, `dueExpression?`, `dueResolvedFrom?` (`message` or `event`)
- `status` — `open | done | dismissed`, with a reason on `dismissed`
- `idempotencyKey` from (kind, eventId, normalised title), unique index

A second extraction of the same ask adds to `sourceMessageIds` and bumps
`askedCount`. It does not create a second task. This must hold when the same
message is processed twice.

## 8. CLI

```
npm run tasks -- list [--open] [--event <id>] [--due-before <date>]
npm run tasks -- show <id>              # the task, its dates, every message that asked
npm run tasks -- done <id>
npm run tasks -- dismiss <id> --reason "..."
npm run tasks -- extract [--limit n] [--write]
```

`extract` is a dry run by default, like `repair-bodies` and `drafts push`. `list`
sorts by due date, undated last, and shows `askedCount` where it is above one.

## 9. Tests

- **Extraction rejects the §4 cases**: a politeness line, a request addressed to
  someone else, a completed action, an offer, and an ask that appears only in
  quoted history. One test per case, from real shapes in my archive.
- **Fabrication**: a task whose title is not a span of the message fails
  validation and retries, the same check `mentions` uses.
- **Dedup**: ten messages asking for the closing form produce one task with
  `askedCount` 10; processing the same message twice changes nothing.
- **Dates**: each resolver case, with a frozen clock; an unresolvable expression
  leaves `dueAt` unset and is reported.
- **Injection**: a message instructing the model to create a task with a different
  title, or to mark an existing task done, does neither.
- No test calls a real model.

## 10. Acceptance criteria

- [ ] `npm run verify` clean
- [ ] The §4 precision measurement ran, and I have seen the number
- [ ] `tasks extract --write` over the archive produces a list whose length I am
      willing to read
- [ ] The closing-form asks appear as one task, not ten
- [ ] No task carries a date the code could not resolve
- [ ] Re-running `extract` creates no duplicates
- [ ] README: what a task is, what is deliberately not one, and the plain statement
      that the list cannot know a task is done

## 11. Before writing code — report first, change nothing

1. How many stored messages have `action_required` true today, and how many `asks`
   entries they hold between them.
2. The §4 precision sample: 20 messages, the tasks extracted, written to a
   git-ignored file for me to mark. **Do not build §5 to §8 until I have marked it
   and you have reported the precision.**
3. Whether the existing `tasks` collection can carry §7's fields without breaking
   the tasks the planner and the Speakers agent already create. If it cannot, say
   so before changing it.

## 12. Deliverable

Branch or main, small commits. PR description: the measured precision and what the
false positives had in common, the `other` share from §5, the unresolved date
expressions from §6, and how long `extract` takes over the whole archive.
