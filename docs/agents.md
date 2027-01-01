# Agents

## Event planner (M1)

Given an event brief, the planner produces a validated timeline and checklist, persists them as
`Task` documents linked to an `Event`, and can be measured across models.

```
normaliseBrief (code) -> generateTimeline (model) -> generateChecklist (model)   [LangGraph StateGraph]
```

The model never computes dates and never invents ids: milestone dates come from the event date in
code (`src/agents/planner/timeline.ts`), and every task's `dueAt` is its milestone's date. LLM output
is validated by strict Zod schemas (`llm-schemas.ts`) that have no id, version or date fields.

### Run the planner

```bash
LOG_LEVEL=warn npm run plan -- --brief examples/brief.json
```

Edit the `date` in `examples/brief.json` if it has passed (a past date is rejected before any model
call). Since M2 the planner **pauses**: it prints the timeline and the proposed checklist and waits for
a human decision; **no tasks are written until you approve** (see [Approval workflow](#approval-workflow-m2)).
Only the Event (phase `planning`) is written up front, because the paused thread hangs off it.

Planning an event that already has a plan waiting does not start a second run; one that already has
agent-created tasks says "already planned" and calls no model (a model rarely repeats its wording, so a
title-only check would add a second copy). `--replan` plans again and adds only task titles that do not
exist yet; nothing is ever deleted.

Idempotency key for tasks: `(relatedEventId, milestoneKey, normalised title)` (case and whitespace
ignored), checked before insert. The event is matched by `brief.eventId` if given, otherwise by
same day + same theme, then by same day + an event titled with the theme.

### Run the evals

```bash
npm run eval -- --models ollama:gemma4:31b,ollama:gpt-oss:20b,ollama:mistral-large-4
```

Calls the real provider (spends credits; not part of `npm test`). Writes `evals/report-<date>.md`.
See `evals/README.md`.

## Approval workflow (M2)

The planner graph can pause for a human decision and resume later, in a different process, with its
state intact. It still sends nothing anywhere.

```
normaliseBrief -> generateTimeline -> generateChecklist -> requestPlanApproval -> persistPlan   (approve / edit)
                                                                               -> recordRejection (reject)
```

```bash
npm run plan -- --brief examples/brief.json     # runs to the approval point and stops
npm run approvals -- list                       # pending requests (orphans flagged) + resumable threads
npm run approvals -- show <id>                  # the plan under review, readable (--json for the payload)
npm run approvals -- approve <id> [--by name]   # resume and persist the plan
npm run approvals -- edit <id> --file edited.json
npm run approvals -- reject <id> --reason "..." # a reason is mandatory
npm run approvals -- resume <threadId>          # continue a stopped thread
```

- A decision is `approve | edit | reject`, never a boolean. `edit` takes the corrected plan (start from
  `show <id> --json`); it is validated against the same schema as the interrupt payload **before** the
  graph resumes, and it may change goals, work items and the checklist but not what code computed (the
  event, the theme, milestone keys, labels or dates). `reject` persists no tasks and records the reason
  on the event; the phase stays `planning`.
- Every request and decision is persisted (`approval_requests`, `approval_decisions`) and never deleted;
  `expired` is a status. Deciding a request twice is an error. `--by`, else `APPROVER_NAME`, else your OS
  user name is recorded as the decider, as given (there is no authentication yet).
- **A run that dies on a provider failure is not lost.** The thread keeps its state at the last
  completed node. `approvals list` shows it under RESUMABLE THREADS with the node that failed;
  `approvals resume <threadId>` re-runs only that node (completed nodes, and the milestones computed
  by `normaliseBrief`, are not repeated).
- **Orphans.** The approval request is written _before_ the thread suspends, so a crash between the two
  leaves a pending request whose thread is not waiting. `approvals list` marks it `ORPHAN` and it cannot
  be decided; `approvals resume <threadId>` re-runs the node, which reuses its request (one request per
  thread, run and node, enforced by a unique index) and suspends.
- **Threads.** One thread per event and purpose, `event:<eventId>:plan` (`src/graph/thread.ts`, parsed
  only there). Planning an event whose thread is waiting continues it; one that stopped is continued;
  a second thread for the same purpose cannot be built.
- **One run per thread at a time, across processes**: a lease in `graph_locks` (released by expiring
  it, 15-minute lifetime for a crashed holder). A second `plan`/`resume`/decision on a thread that is
  running elsewhere gets "is being run by another process"; `approvals list` shows such threads under
  RUNNING NOW.
- Commands that start nothing (the plan is waiting, stopped, or already planned) do not write to the
  event; a re-plan keeps earlier `Plan rejected: ...` notes.
- Every graph node is safe to re-run: LangGraph re-executes an interrupted node from its start on
  resume (verified on the installed version). The approval node's request write is idempotent and
  `persistPlan` uses the M1 natural-key check.

### Autonomy policy

One table, `src/approvals/autonomy.ts`, enforced in code at the service boundary by
`requireAutonomy(action)`. A node cannot opt out and the model is never asked whether something needs
approval. Adding an action without an entry fails the build; `never` cannot be bypassed by any flag,
argument, environment variable or config value.

| Action                   | Level                                                                        |
| ------------------------ | ---------------------------------------------------------------------------- |
| `draft_internal_note`    | auto                                                                         |
| `create_task`            | auto                                                                         |
| `plan_review`            | approve                                                                      |
| `send_external_message`  | approve (nothing sends yet: the entry exists so M4/M5 inherit it)            |
| `delete_anything`        | never                                                                        |
| `draft_external_message` | never: **no implementation** (M4b is off; it was auto). Asking for it throws |

### Checkpoints: operational data, and retention

Checkpoints are **operational data**, not domain data. The no-delete rule governs agent behaviour and
domain data (events, tasks, approvals); checkpoints are the exception because they must be bounded.

- The official `@langchain/langgraph-checkpoint-mongodb` saver runs on the application's one
  `MongoClient` (no second client), in `graph_checkpoints` and `graph_checkpoint_writes`. Their indexes
  are declared in `src/mongo/indexes.ts` and created by `ensureIndexes()` at startup.
- **Retention, `CHECKPOINT_TTL_DAYS` (default 30):** when a thread _completes_ (finished or rejected) it
  is stamped with `expire_at = now + TTL`; a MongoDB TTL index on `expire_at` removes those documents.
  Threads that are paused or stopped never get the stamp, so they are never removed: a thread paused
  for two months still resumes. The package's own `ttl` option is not used because it expires each
  document by its own age, which would delete a paused thread's latest checkpoint. There is no
  delete code in `src/`; MongoDB does the removal, so the no-delete test is untouched.
- `npm run reset-dev-db` drops checkpoint state too, and its output names the unfinished threads it
  discarded.

## Retrieval over MUG's own history (M3)

Searches past event pages, posts, talk abstracts and notes, and suggests speakers with citations.
Retrieval only: no long-term memory store. `speakers candidates` uses it.

### Corpus and speakers

The corpus is files, not APIs: `corpus/sample/` (committed, **fictional**) and `private/corpus/` (the
real material, git-ignored). All real data lives under **one root, `private/`**, with the repository's tree mirrored
inside it (`private/corpus/`, `private/docs/`, `private/evals/triage/`, ...): `PRIVATE_ROOTS` in
`src/privacy/private-roots.ts`. Every command that writes real data refuses a destination outside it, `.gitignore`
ignores `/private/` and nothing else for real data (anchored: a stray `src/private/` is not ignored, and the guard
refuses it), and a test fails if the two disagree. Private-ness is a place, never a file name. Layout and the `manifest.json` format are in [corpus/README.md](../corpus/README.md).
Ingestion fails on a file without a manifest entry, an entry without a file, or a missing classification.

```bash
npm run seed-speakers -- --corpus corpus/sample   # idempotent by handle; seeds BEFORE ingest
npm run seed-organisations -- --corpus corpus/sample   # venues, sponsors, groups; idempotent by (name, kind)
npm run ingest -- --corpus corpus/sample          # chunks + local embeddings; writes chunks only
```

Speakers are seeded by hand from `speakers.seed.json`, never extracted from the corpus by a model. A seed file
may list the `emails` you know for a speaker; a file that does must be git-ignored (`private/corpus/`), and the
loader refuses one that is not. Ingestion only _reads_ speakers (to stamp `speakerId` on their chunks) and never
creates or changes a speaker, event or organisation.

### Embeddings: local, always

`ollama serve` must be running wherever the service runs: it is needed for every query, not just at
ingest. Generation stays on Ollama Cloud; embeddings never leave the machine.

```bash
ollama serve &              # if the desktop app is not already running it
ollama pull nomic-embed-text
```

`nomic-embed-text` returns 768-dimensional vectors; its effective context on the installed tag is
**2048 tokens** (longer input is refused), so chunks are capped at about 1000 tokens. Every chunk records
its model and dimension, and a query from a different model or dimension is refused.

### Search and speaker suggestions

```bash
npm run search -- "change streams" [--kind abstract] [--strategy vector|keyword|hybrid] [--classification public]
npm run suggest-speakers -- "change streams"
```

- Strategies: `keyword` (BM25 in Node / MongoDB Search text on Atlas), `vector` (cosine), `hybrid`
  (reciprocal rank fusion of both; the default).
- Every search has an explicit classification scope; the default is `public`.
- Nothing relevant means **nothing returned**, never the least-bad hit. Each strategy has its own gate,
  applied before anything is fused:
  - **vector**: two gates, both must pass. Absolute: a hit's cosine must reach `VECTOR_MIN_SCORE`
    (default 0.575, calibrated for `nomic-embed-text`). Scale-free: the top cosine minus the median
    cosine of the retrieved set must reach `VECTOR_MIN_GAP` (default 0.05; not applied below 5
    retrieved chunks). On the sample only the absolute gate separates no-answer queries; the eval
    reports both decisions;
  - **keyword**: a chunk must contain at least `KEYWORD_MIN_COVERAGE` (default 0.5) of the query's
    distinct terms. BM25 scores are not comparable across queries, so the gate is on coverage, not on
    the score;
  - **hybrid**: no threshold of its own. It fuses (reciprocal rank fusion) only the hits that passed
    their own arm's gate. The RRF score is a rank statistic, not a cosine, so `VECTOR_MIN_SCORE` cannot
    apply to it.

  `RetrievalService.explain()` returns each arm's gate statistics alongside the hits.

- `suggest-speakers` only names speakers who exist and who have their own chunk among the retrieved
  evidence; every suggestion cites chunk ids. Retrieved text is fenced as untrusted data, and the model
  call has no tools.

### Stores

| `RETRIEVAL_STORE`      | What                                           | Needs                                         |
| ---------------------- | ---------------------------------------------- | --------------------------------------------- |
| `bruteforce` (default) | chunks in a MongoDB collection, cosine in Node | any mongod                                    |
| `atlas`                | `$vectorSearch` + `$search` indexes            | Atlas or `mongodb/mongodb-atlas-local` (9.0+) |

Which is faster depends on size (`npm run bench:crossover`, synthetic 768-dim vectors): brute force
grows about 0.04 ms per in-scope chunk, Atlas stays at 12 to 30 ms up to 30,000 chunks. **They cross at
about 320 chunks**; past about 1,000, use `atlas`.

Chunks live in one collection per embedder (`chunks__ollama_local_nomic_embed_text`); a document's chunks
that are no longer produced are flagged `retired`, never deleted.

### Running the Atlas arm locally (opt-in)

```bash
npm run atlas:up       # docker run mongodb/mongodb-atlas-local:9.0.4 on :27018, waits for the image's healthcheck
ATLAS_LOCAL_URI='mongodb://127.0.0.1:27018/?directConnection=true' npm run test:atlas
ATLAS_LOCAL_URI='mongodb://127.0.0.1:27018/?directConnection=true' npm run bench:crossover -- --sizes 100,1000,10000
```

`npm test` never needs Docker or Ollama; the Atlas tests are a separate Vitest project and skip unless
`ATLAS_LOCAL_URI` is set and the container reports healthy. Remove the container with
`docker rm -f mug-atlas-local`.

### Retrieval eval

```bash
ATLAS_LOCAL_URI='mongodb://127.0.0.1:27018/?directConnection=true' npm run eval:retrieval
```

Writes `evals/retrieval/report-<date>.md`: every (embedder x store x strategy) arm with recall@k, MRR,
no-answer correctness, forbidden (personal) documents returned, latency and corpus size; plus
`suggestSpeakers` grounding with the real model. Uses the `mug_retrieval_eval` database. The embedder is
a matrix dimension (`EVAL_EMBEDDERS`), one value today.

## Speakers agent (M3b)

**The pipeline that chased speakers was removed on 1 January 2027.** It worked out who was due a message, drafted it,
asked for approval and raised tasks ("Reach out to ...", "Call ..."). It ran; then writing messages was switched off
(30 December 2026) and the purpose went with it. No command works out who is due what any more, and a reply in the
[inbox](mail.md#inbox-m4a) is linked to its speaker and changes nothing on their record. Bringing it back costs a restore
from git history and reconnecting it to the approvals and to the inbox.

What is left is the record of where each speaker stands for an event, kept by what you type:

```bash
npm run speakers -- add <speakerId> --event <id>                      # start them in the event's pipeline
npm run speakers -- list --event <id>                                 # speaker, status, last sent, then the messages
npm run speakers -- list --event <id> --all                           # ... including superseded and rejected drafts
npm run speakers -- status <speakerId> --event <id> --set confirmed   # what happened (guarded)
npm run speakers -- remove <speakerId> --event <id> --reason "..."    # declined, with the reason; nothing is deleted
npm run speakers -- show <messageId>                                  # one stored draft, readable
npm run speakers -- sent <messageId>                                  # you sent a stored draft
npm run speakers -- sent --speaker <id> --event <id> --kind invitation --on 2026-11-01
                                                                      # you sent something outside this system
npm run speakers -- candidates --event <id> --topic "change streams"  # M3's suggestSpeakers
```

**The pipeline is only as current as what you have told it.** Nothing here sends, calls a model or writes message text.

A send is recorded with `sent --speaker ... --kind ... --on <date>`: a message already `sent`, with no text,
`sentBy: recorded:<name>`, dated `--on`. Recording the same send again changes nothing (an explicit `--round` makes the
natural key the check; otherwise a recorded send of the same kind on the same day is the same send), and it is refused if
a stored draft of that kind is still waiting (mark that one instead). Marking an invitation sent moves the speaker
`idea → invited`; marking a thank-you sent moves `slides_received → thanked`. A `sent` repeated after a crash finishes the
status step it missed.

**What was stored before the removal stays**: the messages, the tasks, the approval requests and the saved runs. A
request about speaker drafts can still be read with `approvals show`; a draft that was never approved cannot be marked
sent, and nothing can approve it now.

### Status transitions

`src/agents/speakers/transitions.ts`, one table with a guard. Anything else throws
`IllegalTransitionError`, and a status without a row fails the build.

```
idea              -> invited, declined
invited           -> confirmed, declined, idea      (idea = parked)
confirmed         -> abstract_received, declined
abstract_received -> slides_received, declined
slides_received   -> thanked
declined          -> idea                           (re-approach for a later event)
thanked           -> (terminal)
```

### How a speaker is reached

A speaker has `emails` (may be empty, lower-cased, unique across speakers) and `handles` (`linkedin`, `whatsapp`,
`other`); a speaker with handles and no email is the normal first state. `chooseDelivery` reads what we know now, an
address first, then a handle, and a recorded send is stored with that channel. It is never stored as a preference. Seed
`handles` in `speakers.seed.json`.

When someone replies by email, `npm run inbox -- link <messageId> --speaker <id> --event <id> --adopt-address` also
records the sender's address on the speaker. Without `--adopt-address` nothing about the speaker changes.

**Two ways an address gets on a speaker, and the record says which.** `seeded`: you typed it in the seed file's
`emails` because you know it (a claim). `adopted`: `--adopt-address` read it from the From of a message you linked
(evidence). `emailSources` keeps one entry per address and source, with the date and, for adopted, the message.
Both pass the same check (a valid address, lower-cased; the seed also refuses reserved domains). A seeded address
that another speaker already has is a **conflict**: `seed-speakers` prints it, changes neither speaker, and exits 1.
Taking an address out of the seed removes it, unless it was also adopted. **Nothing a model produces ever becomes an
address**, by either path (`test/unit/speaker-emails-writers.test.ts` fails on any other writer). After seeding
addresses, `npm run inbox -- relink --dry-run` shows what they would link.

### Names

`preferredName` is set by a human (in `speakers.seed.json`, or on the speaker document); `name` is the full name exactly
as stored. **No code splits or shortens a name**: names do not divide into first and last the same way across cultures, so
there is no "first name" slot, and a test fails if `src/` ever calls `split` on a name.

### What these commands may write

`messages` and `speakers.perEvent[]`, nothing else. They never create a speaker, never change a speaker's name, email,
bio or photo, and never touch an event's date, venue or agenda. A test compares those fields before and after.
