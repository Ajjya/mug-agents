# M3b — Speakers agent (spec for Claude Code)

**Status: the chase pipeline was removed on 1 January 2027.** The sections that specified it (the graph, `decideActions`,
drafting, approval of drafts, the chase policy, the trajectory evals) came out of this file in the same commit as the
code; both are in git history. What follows is what still holds. Section numbers are the original ones. What was built at
the time is in `docs/m3b-pr-description.md`.

Project: **mug-agents**. Milestone: **M3b** (the project doc's M2 deliverable, reordered: it needs M3's retrieval to be useful).
Depends on M0–M3 merged, including the M3 review fixes.

---

## 1. Goal

Keep, for one event, which speaker is at which stage, and change it only by what I say happened. I write to speakers
myself, by hand, usually on LinkedIn, and record it (`speakers sent --kind invitation`).

It sends nothing and writes no message text.

## 2. Out of scope

Sending or drafting messages, working out who is due one, and changing a status from a reply.

## 3. Design rules

1. **No new state machine in prose.** Allowed status transitions are a table with a guard, like the autonomy table. An illegal transition throws.
2. **Version rule unchanged:** read installed versions, verify APIs, do not write framework code from memory.

## 4. Domain additions

### 4.1 `messages` — the drafts collection

The project doc's `messages` collection, created here. Same schema pattern as M0 (Input / Doc / Patch, `.strict()`, codecs at the boundary).

Fields: `eventId`, `speakerId`, `kind` (`invitation`, `chase_*`, `thank_you`), `channel`, `round`, `subject`, `body`, `facts`, `status` (`draft | approved | rejected | sent | superseded`), `rejectionReason?`, `approvalRequestId?`, `idempotencyKey`, `sentAt?`, `sentBy?`.

- `idempotencyKey` is derived from `(eventId, speakerId, kind, round)` and has a unique index: the same send recorded twice is one message.
- Messages drafted before the removal stay, and stay readable. New ones are only sends I record.
- Nothing is deleted.

### 4.2 Status transitions

`speakers.perEvent[].status` already exists. Add `src/agents/speakers/transitions.ts` with one exported table of allowed transitions and a guard:

```
idea              -> invited, declined
invited           -> confirmed, declined, idea        // idea = parked, not a regression
confirmed         -> abstract_received, declined
abstract_received -> slides_received, declined
slides_received   -> thanked
declined          -> idea                             // re-approach for a later event
thanked           -> (terminal)
```

Anything not in the table throws `IllegalTransitionError`. Exhaustiveness is checked at compile time: adding a status without transitions fails the build.

### 4.3 What the commands may not write

They write `messages` and `speakers.perEvent[]`. They never create a speaker, never edit a speaker's name, email or bio, and never touch an event's date, venue or agenda. Count and checksum those fields around the commands.

## 5.3 How a change is learned

Two inputs, both mine:

- `npm run speakers -- sent ...` records that a message went out.
- `npm run speakers -- status <speakerId> --event <id> --set confirmed` records what happened, through the §4.2 guard.

State this plainly in the docs: the pipeline is only as current as what I have told it.

## 8. CLI

```
npm run speakers -- add <speakerId> --event <id>
npm run speakers -- remove <speakerId> --event <id> --reason "..."
npm run speakers -- list --event <id>             # pipeline table: speaker, status, last sent
npm run speakers -- show <messageId>
npm run speakers -- sent <messageId>
npm run speakers -- sent --speaker <id> --event <id> --kind <kind> --on <date>
npm run speakers -- status <speakerId> --event <id> --set <status>
npm run speakers -- candidates --event <id> --topic "..."   # M3's suggestSpeakers, unchanged
```

## 10. Tests

- **Unit:** the transition guard including every illegal transition; `idempotencyKey` derivation.
- **In memory and on `mongodb-memory-server`:** a send recorded twice is one message; a status write changes only that event's entry; the forbidden writes of §4.3.

## 11. Acceptance criteria

- [ ] `npm run typecheck`, `npm run lint`, `npm test` clean, no network, no Docker, no Ollama
- [ ] An illegal status transition is refused
- [ ] No command creates a speaker or alters a speaker identity field or an event's date/venue/agenda
- [ ] Docs: the transition table, and the plain statement that the pipeline is only as current as what I have told it
