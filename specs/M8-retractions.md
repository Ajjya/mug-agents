# M8: a note can say something is no longer so (scoped 16 Dec, built 17 Dec)

Plans change: a speaker drops out, a venue changes, a co-host falls away. Today a note can only add facts. M8 lets a
note retract one. The bot proposes the removal, shows everything that disappears with it, and writes nothing until
Write. Nothing is deleted from history: the ledger keeps what was there, when it changed, and the words that changed it.

## What happens today (measured on 16 Dec, real model, real record)

`npm run telegram -- dry` on the three example notes, against February ("Vector search in production"):

| Note | What the bot proposes today |
|---|---|
| "Lisbon JUG is not co-hosting February any more" | **adds** Java User Group Lisbon as a co-host (asks join or replace), and offers to remove the notes line "Co-host: Lisbon JUG" *because it is now linked* |
| "the venue for the February meetup is no longer NORVELA" | "Nothing in this note to write." The model returned no venue span. |
| "Basil dropped out of the February meetup" | **creates a new speaker "Basil"** and adds him to the event |

And on the live bot at 17:03, "Lisbon JUG is NOT co-hosting the February meetup, only python UG" was written:

- the JUG half was dropped without a word: no field, no note;
- "python UG" did not match "Lisbon Python User Group", so a second organisation was created and joined as a co-host
  (the join/replace question was answered "Joins"; "only" is not one of the words that mean replace);
- the stale line "Co-host: Lisbon JUG" is still in the notes.

The extractor has no notion of polarity: it copies a name it sees beside "co-host" whatever the sentence says about
it. That is the first thing M8 fixes, before any removal exists, because a retraction that reads as an addition does
the opposite of what was meant.

## Telling a retraction from a fact

1. **The model reports retractions separately.** The note-intake schema gains a list `no_longer`, each item
   `{ field: 'co_host' | 'venue_name' | 'speaker_name', name: <span>, words: <span> }`. `name` is what is no longer
   so ("Lisbon JUG") and `words` the part of the note that says so ("is not co-hosting February any more"). Both must
   be verbatim spans of the note, as every field is today. The prompt says that something the note calls not so, no
   longer so, cancelled, off or dropped goes in `no_longer` and never in the fields.
2. **Code checks the words, not the model's word for it.** `words` must contain a cue from one closed list:
   *not, no longer, any more / anymore, dropped out, pulled out, withdrew, cancelled, fell through, is off, won't,
   can't make it, isn't, aren't, out of*. No cue: not taken, and the bot says so ("'…' does not say it is no longer
   so: not taken").
3. **A fact next to a negation is never added silently.** **Shipped 16 Dec, ahead of M8 (`909d416`).** A value
   whose own clause holds a cue (*not, no longer, any more, dropped out, pulled out, fell through, withdrew,
   cancelled, called off, never, only, instead*, and any *…n't*) outside its own span is held. It is asked first,
   "[Added] [No longer] [Neither]", and is never written until Added: apply checks it again. A clause is the text
   between `.` `;` `,` `!` `?`, a line break and "but". A cue inside the span is the value's own wording ("no food").
   Until M8, No longer writes nothing and says so: "Nothing was removed: a note cannot retract a fact yet". With M8,
   if the model also listed the span in `no_longer`, it is a retraction and not asked.

   **Why it holds: the guard is code, not the model.** Code scans the clause around each value for the cue words
   itself. The model is not asked whether a sentence is negative. On 16 Dec the same sentence, "Lisbon JUG is not
   co-hosting February any more", gave a co-host span in one dry run and none in the next. A guard that depended on
   the model noticing the negation would have worked every other time. M8 keeps this split: the model's `no_longer`
   list says WHAT is retracted, and code decides WHETHER a value may be written. A value with a cue in its clause is
   never written on the model's word alone.
4. **"Only", "instead" and "replaces" name what disappears.** "Only" stays a question (Joins / Replaces), never read
   as Replaces by itself, because Replaces takes co-hosts off (confirmed 16 Dec). When a note replaces a
   list (co-hosts), each value that goes is its own line, "✕ co-host: Lisbon Python User Group, removed". It is no
   longer the hidden consequence of a Joins/Replaces button. The Joins/Replaces question stays for notes that say
   neither, and its "Replaces" answer lists what disappears before Write.
5. **A retraction names something on THIS event, or nothing happens.** It is matched only against what the event
   holds:
   - co-hosts: name or alias;
   - the venue: name or alias;
   - speakers on the event: full name, or a first name that only one of them has ("Basil"). Several match: asked.

   A retraction never creates an organisation or a speaker. If nothing linked matches but a notes line names it, the
   line is what is offered (see below). If nothing at all names it: "Nothing on the record says Lisbon JUG is
   co-hosting February: nothing to remove."
6. **Matching the event:** as today. The retracted name counts as a mention: "no longer NORVELA" already matched
   February by its venue.

## What a retraction does, field by field

Everything listed here is shown in the proposal before Write. A line marked *goes with it* is not optional; a line
marked *offered* is its own item with its own ☐.

### Co-host

- Removes the organisation's id from `coHostOrganisationIds`. The organisation stays in the directory.
- Nothing else in the record hangs off a co-host. The activation form's "collaboration" answer becomes "No" when
  the list empties, and the proposal says so.
- If the activation form or the listing is recorded as produced (`produced`), the proposal warns: "The listing was
  marked published on 2 Dec: it may still name them. Update it yourself." The bot does not edit what is published.

### Venue

- Removes `venueOrganisationId`.
- *Goes with it:* `venue.contactId` and `venue.arrivalTime`. They are that venue's person and that venue's setup
  time, and they mean nothing without it.
- `venue.mode`: physical becomes `tbc`. Virtual is not touched by "no longer NORVELA".
- *Offered:* `capacity`, always as its own item: never removed silently and never kept silently (decided 16 Dec). A
  capacity from a venue's mail is wrong for the next venue: February's 50 comes from NORVELA's mail ("The room has
  seats for 50 people"), the 60-versus-50 problem again. The item says where the capacity came from.
- The proposal shows what becomes blocked: "After this: Activation form and Listing are blocked on a venue."
- The same warning as co-hosts when an output naming the venue is recorded as produced.
- The organisation stays in the directory.

### Speaker ("Basil dropped out")

- Their status for this event becomes `declined`, with `statusReason` set to the note's words. This goes through the
  existing transition table, so it is refused where the table refuses: from `slides_received` or `thanked` there is
  no `declined`. Then the bot says so and writes nothing. This is the same path as `speakers remove`, which is
  already "NOT a delete".
- **Their talk is KEPT** (decided 16 Dec: nothing is deleted in this project). The talk, `speakers.<speakerId>`, stays
  on the event as it is, and so do their speaker document, photo and deck.
- **A declined speaker is excluded from everything that is published:** the brief, the listing, the speaker posts.
  The run of show and what is made from it (the MC script, the event deck) also leave them out (confirmed 16 Dec). **Readiness skips them:** no post, abstract or photo is asked for a
  declined speaker, and they do not count as the confirmed speaker. The proposal shows each place they leave.
- Their `speaker` segment in the run of show stays in the record, marked declined; it is shown and skipped.
- Approval requests waiting for this speaker and event (a draft to them) are **listed**, not rejected:
  "A draft to Basil waits for approval: reject it with `npm run approvals -- reject <id> --reason "…"`". Rejecting stays the
  approvals path's own step. The Speakers agent drafts nothing new for a declined speaker: `declined` has no kinds.
- A produced speaker post for them gets the same warning as above.

### Not retractable in M8

- **Single values:** date, start and end time, city, capacity on its own, food, online, a talk's duration or
  language. A change with a new value ("now at 19:00") is already a replace. A bare "capacity is no longer 50" is
  answered: "Not removed by a note: `npm run event -- set <id> --field capacity --clear`." An event that suddenly has
  no date or start time is rarely what is meant, and the date is how notes and mail find the event.
- **Un-confirming** ("Basil hasn't confirmed after all"): the table has no way back from `confirmed` but `declined`,
  so the bot says that instead of guessing.

## Free-text notes lines that say the same thing

- Every line of the event's `notes` that names the retracted thing, by its name, an alias or the speaker's name, is
  offered for removal on its own ☐, shown verbatim: "remove from the event's notes: 'Co-host: Lisbon JUG' (no longer
  so)". This is the same mechanism as today's linked-organisation offer, with the reason worded for a retraction.
- **Whole line or nothing.** A line is never edited or rewritten: the organiser's words are not reworded by the bot.
  A line that also says something else ("NORVELA offered the room; JUG co-hosting") is shown whole, with "this line
  also says other things". Then it is the organiser's call.
- When the notes line is the only place a thing is stated, as with JUG on February (it was never linked), the
  retraction is that line alone.
- A line that does not name it ("the Java folks are co-hosting") is not found. Lines are not interpreted.
- The ledger keeps the whole notes text as it was before.

## History: nothing deleted

- No document is deleted: the organisation, the speaker and the files all stay. Each removed leaf goes into the
  ledger with its `before` and no `after`. The source is the note's proposal and the quote of the retraction words,
  declared like any note write.
- **Speakers are not in the ledger today**, because the ledger covers events and organisations. A speaker's status
  for an event keeps only its current value and reason, so "Basil was confirmed until 16 Dec" would be lost. M8 adds
  `speaker` to the ledger entities. The cost: every write to the speakers collection then needs a declaration. That
  covers the Speakers agent (`agent`), the inbox linker, the CLI (`typed`) and notes, the same rule that already
  refuses an undeclared event write.
- **The page:** a value that is empty because a note removed it shows "removed 16 Dec by a note: 'dropped out'
  (was: Basil …)" instead of a bare "(empty)". The event's feed lists the removal under its proposal. A removed
  co-host appears the same way in the co-host row's history.

## How it looks (both surfaces)

```
Vector search in production (23 February)
1. ☐ ✕ co-host: Java User Group Lisbon, no longer
   from your words: "is not co-hosting February any more"
2. ☐ remove from the event's notes: "Co-host: Lisbon JUG" (no longer so)
After this: co-hosts are Lisbon Python User Group.
Tap a number to confirm it, then Write. Nothing is written until then.
```

## Tests (each on the model stub and on the dry run's real-model path where it matters)

- The three example notes and the 17:03 note: each is proposed as a retraction or asked, never as an addition.
- A negated span with no `no_longer` entry is asked with three buttons, never proposed.
- `words` without a cue is not taken.
- A retraction never creates an organisation or a speaker.
- A retraction of something the event does not hold: said, and nothing proposed.
- Co-host removal: the id goes, the organisation stays, and the ledger holds the list before and after.
- Venue removal: the contact and arrival time go with it, mode becomes `tbc`, capacity is always its own item.
- Speaker: declined through the table, refused from `slides_received`. The talk and segment stay. The declined
  speaker is absent from the brief, the listing, the posts, the MC script and the deck, and skipped by readiness.
  The status change is in the ledger.
- Notes lines are offered whole, never edited. A line saying two things is flagged.
- The page shows "removed … (was …)" for a value a note removed.
- A speaker write with no declaration is refused.
- Write from either surface; a stale version is refused, as today.

## The record, fixed 16 Dec (typed commands, in the ledger as typed)

- `npm run event -- co-host <February> --remove <python UG>`: co-hosts are now Lisbon Python User Group only
  (version 9).
- `npm run event -- notes <February> --remove-line "Co-host: Lisbon JUG"`: the notes are now "NORVELA offered the
  room" (version 10). That line is also the linked venue's; it stays until you say.
- "python UG" was merged into Lisbon Python User Group, not renamed:
  - `npm run events -- organisation-remove <python UG>` removed it. This is the one delete in the project, and it
    is the organiser's: it refuses while any event (venue, co-host), contact, linked mail or open note refers to
    the organisation, and names each. The ledger keeps the whole organisation as it was (`removed: true`). It lives
    under `scripts/`, so agents (`src/`) still never delete, and `test/unit/no-delete.test.ts` holds `scripts/` to
    this delete and the dev reset.
  - `npm run events -- organisation-identify <Lisbon Python User Group> --alias "python UG"` added the alias. The
    organiser wrote it that way unprompted, which is the evidence an alias is built on. The near-name question is a
    safety net, not a substitute for knowing the words actually used. A note saying "python UG" now links Lisbon
    Python User Group with no question; "Lisbon Python UG" (not an alias) is asked.

The near-name question shipped with the guard (`909d416`): a name close to a stored organisation is asked ("the same
as Lisbon Python User Group?") before a new one is offered.

## As built (17 Dec)

- `no_longer` is in the note-intake schema (`src/events/speaker-intake.ts`); the cue list is `retractionCue` in
  `src/intake/note/guards.ts`; what a retraction proposes is `src/intake/note/retract.ts`, and Write is
  `src/intake/note/apply.ts`. Tests: `test/unit/note-retractions.test.ts`.
- The model's report wins over its own field: a name it put both in a field and in `no_longer` (with a cue) is only
  retracted, never added, asked or reported "already on the record".
- Found while building: a co-host, venue or speaker ALREADY on the event, named beside a retraction cue ("not",
  "dropped out", not "only"), was reported "Already on the record" and never asked. It is now held and asked like any
  other negated value, and No longer retracts it.
- A held value answered No longer is retracted as `no_longer` would have been (the organiser's answer stands for the
  cue); a single value is answered with the command that clears it. Mail keeps its old answer: mail does not retract.
- "Replaces" on co-hosts adds one ✕ line per co-host that goes (`coHostRemoved`, ticked, each untickable); Write takes
  off only the ticked ones. A pending proposal stored before this still replaces as it said.
- A repository patch can take a top-level field off (`withUnset`, `$unset`): `venueOrganisationId`, `capacity`. The
  same makes `npm run event -- set <id> --field capacity --clear` work; before, a cleared top-level field was an empty
  patch and refused.
- Speakers are a ledger entity. The Speakers agent's own writes declare `agent: Speakers agent` unless a typed command
  around them declares itself; the inbox's `lastInboundAt` declares `agent: inbox linker`; the seed declares the seed
  file. The page shows a declined speaker's status change from the speaker's ledger, and the event's feed lists it
  under the note that made it.
- Dry run with the real model (gemma4:31b, 17 Dec) on the real record: all three example notes and the 17:03 note come
  back as `no_longer` items. JUG and Basil are not on February's record any more, so those say "nothing to remove"; the
  NORVELA note proposes the venue, the capacity of 50 (from NORVELA's mail) and the notes line, each unticked.

## Decisions (16 Dec)

1. Single values stay out of M8. A new value already replaces the old one.
2. A dropped speaker's talk is kept, never removed. Declined speakers are excluded from everything published, and
   readiness skips them.
3. A removed venue leaves the mode `tbc`, the activation form's own word. Unset would read as never asked.
4. Capacity is offered as its own item when the venue goes, never removed or kept silently.
5. A declined speaker is also left out of the run of show, the MC script and the deck. Their segment is kept and
   marked declined.
6. "Only" stays a question, never read as Replaces.
7. Duplicates are merged, not renamed: the stray organisation is removed by the guarded command once nothing
   refers to it, and the words the organiser used become an alias of the real one.
