# M4d — Linking mail to events (spec for Claude Code)

Project: **mug-agents**. Milestone: **M4d**.
Depends on M0–M4c merged.

---

## 1. Goal

No stored message is linked to an event. All 478 are unlinked, and that one gap
disables two things that are already built and tested:

- **Deadlines.** Of 31 extracted tasks, 1 has a date. "within 7 days of your
  event" has nothing to count from.
- **Deduplication.** Tasks group by kind and thread, because the event is unknown.
  The closing-form reminders arrive in separate threads, so they stay separate
  tasks. The README already lists "one task, not ten" as unmet.

This milestone adds no feature. It turns on two that are waiting.

## 2. Out of scope

Guessing. No model is called anywhere in this milestone, and no rule infers an
event from date proximity alone. Linking a message to a *speaker* keeps the rules
it already has; this is about the event.

## 3. Why the existing rules link nothing

`relink` reaches an event through a speaker's `perEvent`, so a message links to an
event only when its sender is a speaker with a stored address. Three speakers now
have one, which moves 4 messages. The other 474 have no path to an event at all.

An event needs its own identifying facts, matched in code — the same shape as the
speaker addresses we just fixed: **I supply what identifies the thing, code matches
it exactly, the model is never asked.**

## 4. Domain additions on `events`

Both are written by me, in the event record. Both are optional.

- **`aliases`** — the strings that actually appear in my mail about this event:
  `["LISBON - NOV 2026", "MUG Lisbon x JUG Lisbon NOV 2026", "MUG Lisbon x Java User Group"]`.
  Matched case-insensitively against the **subject**, as a whole substring. Not
  tokenised, not fuzzy: an alias either appears or it does not.
- **`externalIds`** — ids or URLs the platforms use for this event: a Luma event
  URL, a Meetup event id, a monday.com pulse id. Matched exactly against the body
  and against URLs in it.

Validate on write: an alias shorter than 8 characters is refused (too loose), and
the same alias on two events fails the whole write, naming both. An alias that
matches nothing is fine and is reported, not refused — I may add it before the
mail arrives.

**Report before implementing:** whether the event record already holds anything
like these, and what a Luma or Meetup URL in my stored bodies looks like, so
`externalIds` matches the real shape rather than an assumed one.

## 5. The rules, in order

`relink` gains event linking. Strict precedence, first match wins:

1. **Manual link.** Already set by `inbox link`. Never overwritten.
2. **Thread inheritance.** Any message in the thread is linked to an event → the
   whole thread is. This currently passes an event on only when the earlier
   message is linked to the same *speaker*; widen it to the event alone.
3. **External id.** An `externalIds` value appears in the body or in a URL in it.
4. **Alias in the subject.** An `aliases` value appears in the subject.
5. **Calendar part.** The message carries a calendar part whose start date equals
   an event's date, and exactly one event has that date.
6. **Otherwise unlinked.** This is a normal outcome, not a failure.

**Two events match at any step → no link**, and the message is reported with both
candidates. A wrong event is worse than none: it would give a task a deadline
counted from the wrong date.

Do **not** add the "exactly one active event" fallback I proposed earlier. The
duplicate smoke-test events showed how that breaks, and it is a guess wearing a
rule's clothes.

## 6. Reporting

`relink --dry-run` reports, per rule, how many messages it would link, and lists:

- every message with two or more candidate events, with the candidates
- every alias that matched nothing
- how many messages remain unlinked

That first list is where I learn which aliases to add.

## 7. Turning the two waiting features on

Once linking exists, both change behaviour, and both must be re-run and measured:

**Dedup widens.** The grouping key becomes kind and event where the event is known,
and kind and thread where it is not. Report how many existing tasks would merge,
and whether the closing-form reminders become one task. That is the README
limitation being lifted or not, and I want the number either way.

**Dates resolve.** An event-relative expression ("within 7 days of the event",
"before the event", "after the event") resolves against the linked event's date.
Report how many of the currently undated tasks gain a date.

Merging tasks that are already stored changes data I have seen. Do it behind an
explicit command with a dry run, as everything else in this project does, and never
merge a task I have closed.

## 8. Housekeeping, in the same milestone

Three events sit in `planning`, two of them duplicates of "MUG Sample City Winter
Meetup (smoke test)". They have been in the way since November: they broke the
"one active event" idea and they will match the calendar-date rule by accident.

Give me a command to cancel or remove them, and tell me which it is; I will run it.
Do not delete them on your own.

## 9. Tests

- Each rule in §5, in isolation, including the precedence between them.
- Two candidate events → no link, and the message is reported.
- An alias is matched as a whole substring, case-insensitively, and a 7-character
  alias is refused on write.
- The same alias on two events fails the write and names both.
- Thread inheritance passes an event on without a shared speaker.
- Re-running `relink` changes nothing on the second pass.
- A manual link is never overwritten by any rule.
- No test calls a model; assert that nothing in the linking path can.

## 10. Acceptance criteria

- [ ] `npm run verify` clean
- [ ] `relink --dry-run` reports per rule, and lists ambiguous messages and unused
      aliases
- [ ] With aliases I supply for the November and February events, a meaningful
      share of my mail links — report the number, whatever it is
- [ ] No message is linked to two events, ever
- [ ] Re-running `relink` is a no-op
- [ ] The closing-form question is answered with a number: one task, or still many
- [ ] README: the rule order, and the plain statement that an ambiguous message
      stays unlinked on purpose

## 11. Before writing code — report first, change nothing

1. What the event record holds today that could serve as an alias or an external
   id.
2. What a Luma, Meetup and monday.com URL looks like in my stored bodies, with one
   real example of each, so §4's matching fits the real shape.
3. How many of the 478 carry a calendar part whose date matches exactly one event's
   date — that tells us whether rule 5 is worth having.
4. Whether widening thread inheritance (rule 2) can link a message to an event
   through a thread that spans two events, and what you would do about it.

## 12. Deliverable

Branch or main, small commits. PR description: how many messages each rule links on
my data, how many tasks merged, how many gained a date, and the aliases I had to
supply to get there.
