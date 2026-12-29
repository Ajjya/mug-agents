# M4d: linking mail to events

No message was linked to an event (0 of 478), which left two built features idle: event-relative deadlines and
grouping tasks by event. This milestone adds the linking. It calls no model and guesses nothing from dates.

## Data fixed first

- **February event** ("Vector search in production"): the date was changed through the
  events repository from `2027-02-19T18:30:00.000Z` (version 1) to `2027-02-23T18:30:00.000Z` (version 2). The
  18:30 start is unchanged.
- **Candidate aliases** are in `private/events/candidate-aliases.tsv` (git-ignored, mode 600). They are proposals
  only: no alias or external id is on any record yet.
- **November date** inferred from the mail: Wednesday 4 November 2026, 18:00 Lisbon (`2026-11-04T18:00:00.000Z`).
  Luma moved it on 21 Oct from a 10 Nov placeholder, and the venue agreed the 4th. The record does not exist
  yet; you create it.

## What changed

- `events`: optional `aliases` (matched in the subject) and `externalIds` (matched in the body), each at least 8
  characters. The same value on two events refuses the whole write and names both events.
- `npm run events -- list | add | identify | cancel`. Cancel sets the phase to cancelled; nothing is ever deleted.
- `inbox relink` gains an event phase: manual → thread → external id → alias → unlinked. A message is linked only
  when every rule that speaks names the same event; otherwise it is reported with all its candidates. The event phase
  runs on platform mail. The sender phase now considers every message with no speaker link, not only `unlinked` ones.
  The calendar-part rule was dropped.
- `inbox link <id> --event <id>` with no `--speaker`.
- `eventLinkedBy` on inbound messages records which rule made the link.
- Task dedup key: (kind, event) when the kind is event-identified (`TASK_KIND_IDENTITY`: `submit_form` and
  `reimbursement`) and the message is linked; otherwise (kind, thread).
- `eventLinkResult` on every message relink has seen: `linked`, `no_candidate`, `ambiguous_two_events` or
  `ambiguous_thread_mention`.
  `tasks apply-events [--write]` merges stored open tasks and dates undated ones from the event. Closed tasks are
  never touched.

## Numbers on the real data (PROJECTED: the aliases are not confirmed yet)

These numbers come from running the linking rules in memory against the 478 stored messages, with every candidate
in the file applied to a stand-in November event and to the February event. Platform ids are matched in `bodyText`
only (quoted history cut); all 10 platform-id links have the token in the message's own text.

| rule        | messages linked                  |
| ----------- | -------------------------------- |
| thread      | 77                               |
| external id | 10                               |
| alias       | 5                                |
| **total**   | **92** (85 November, 7 February) |

| left without an event    | messages |
| ------------------------ | -------- |
| no_candidate             | 386      |
| ambiguous_two_events     | 0        |
| ambiguous_thread_mention | 0        |

Every candidate alias and id matched at least one message.

Tasks (31 open from mail): 17 would have linked mail. 14 of those are thread-identified kinds and are never merged.
Event-identified: **the two November `submit_form` tasks become one** (both say "closing form", so their
code-derived discriminator agrees; an activation-form task would stay separate); one `reimbursement` task is re-keyed.
No form task is undetermined. **1 task absorbed in all.** Dates gained: **0**. No stored task keeps an event-relative deadline.

Aliases supplied: the 6 November and 2 February aliases plus the 2 November external ids in the candidate file,
subject to your confirmation.

## Not done

- The two smoke-test duplicates are not cancelled. The commands are
  in the summary; you run them.
- New mail is linked to events when `relink` runs, not at poll time.
