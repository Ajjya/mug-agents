# mug-agents

Runs the paperwork of MongoDB User Group Lisbon's events. It keeps **one record per event** and fills it from what the
organiser already writes and receives; everything an event needs is then produced from that record.

- **In:** notes and receipts from [Telegram](#telegram-intake-m6) or a [local page](#the-local-page-and-the-provenance-ledger-m7),
  and [labelled Gmail](#inbox-m4a), read once a day. Models read them and propose; code checks each proposal against the
  words it came from; nothing from a note or a mail reaches the [event record](#the-event-record-m5) until you press Write.
- **Out:** the event brief, the closing expense report, the [slide deck](#the-event-deck-m12), a
  [plan](#event-planner-m1) and checklist per event, a [task list](#tasks-from-mail-m4c) from your mail, and what is
  still missing for each output.
- **Speakers:** an [agent](#speakers-agent-m3b) works out who is due a chase or a thank-you and tells you. You write the
  message and send it.

**It writes no messages or drafts, sends nothing to anyone but you, and changes nothing in your mailbox**: Gmail access is `gmail.readonly`, and the
Gmail drafts feature is [off](#gmail-drafts-m4b-off). The only messages it sends are the bot's, to your own Telegram chat.

What it talks to: MongoDB; Ollama Cloud for generation and a local Ollama for embeddings; the Gmail API (or IMAP),
reading only; Telegram; and, optionally, a [relay on Cloudflare](#a-relay-for-weekends-telegram-through-cloudflare-m10)
that holds Telegram's messages while the Mac is off. What leaves the machine: [docs/data-handling.md](docs/data-handling.md).
It is a NestJS service and a set of `npm run` commands; each milestone (M0 to M12) has its spec in `specs/`.

## Requirements

- Node.js >= 22.9 (developed on 26; the project is ESM-only because NestJS 12 is ESM-only)
- A MongoDB to run against (local `mongod` is fine). Tests do **not** need one: they start an
  in-memory `mongod` via `mongodb-memory-server` (binary downloaded on first run).

## Run

```bash
npm ci
cp .env.example .env     # then edit if needed
npm run start:build       # build + start (reads .env via node --env-file-if-exists)
```

Or `npm run build && npm start`. To keep the page, the bot and the daily run going without a terminal:
[Left running](#left-running-launchd-and-one-status-command).

### Environment variables

Validated with Zod at boot (`src/config/env.schema.ts`). Invalid or missing values exit non-zero
with a list of every problem.

| Variable                                                                      | Required            | Default                                                       | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------- | ------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MONGODB_URI`                                                                 | yes                 | –                                                             | `mongodb://…` or `mongodb+srv://…`                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `MONGODB_DB`                                                                  | yes                 | –                                                             | Database name                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `NODE_ENV`                                                                    | no                  | `development`                                                 | `development` \| `test` \| `production`                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `PORT`                                                                        | no                  | `3000`                                                        |                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `LOG_LEVEL`                                                                   | no                  | `info`                                                        | `silent` \| `fatal` \| `error` \| `warn` \| `info` \| `debug` \| `trace`                                                                                                                                                                                                                                                                                                                                                                                      |
| `OLLAMA_BASE_URL`                                                             | no                  | `https://ollama.com/v1`                                       | OpenAI-compatible endpoint                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `OLLAMA_API_KEY`                                                              | at first model call | –                                                             | **Secret.** Not required at boot or for `npm test`                                                                                                                                                                                                                                                                                                                                                                                                            |
| `OLLAMA_MAX_CONCURRENCY`                                                      | no                  | `3`                                                           | Provider limit, not a tuning knob                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `LLM_MODEL_LADDER`                                                            | no                  | `ollama:gemma4:31b,ollama:gpt-oss:20b,ollama:mistral-large-4` | Ordered rungs; unknown provider or duplicates rejected                                                                                                                                                                                                                                                                                                                                                                                                        |
| `LLM_PRICES`                                                                  | no                  | `{}`                                                          | JSON map model ref → `{inputPerMTok, outputPerMTok}`                                                                                                                                                                                                                                                                                                                                                                                                          |
| `LLM_TIMEOUT_MS`                                                              | no                  | `60000`                                                       | Per provider call                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `CHECKPOINT_TTL_DAYS`                                                         | no                  | `30`                                                          | Days a finished thread's checkpoints are kept; paused/failed threads never expire                                                                                                                                                                                                                                                                                                                                                                             |
| `APPROVER_NAME`                                                               | no                  | OS user                                                       | Recorded as the decider when `approvals` has no `--by`                                                                                                                                                                                                                                                                                                                                                                                                        |
| `OLLAMA_LOCAL_BASE_URL`                                                       | no                  | `http://127.0.0.1:11434`                                      | Local Ollama, for embeddings only                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `EMBEDDING_MODEL`                                                             | no                  | `nomic-embed-text`                                            | Local embedding model; recorded on every chunk                                                                                                                                                                                                                                                                                                                                                                                                                |
| `EVAL_EMBEDDERS`                                                              | no                  | `ollama-local:<EMBEDDING_MODEL>`                              | Embedders the retrieval eval compares                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `RETRIEVAL_STORE`                                                             | no                  | `bruteforce`                                                  | `bruteforce` or `atlas`                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ATLAS_LOCAL_URI`                                                             | no                  | –                                                             | mongodb-atlas-local, for the Atlas arm of tests and eval                                                                                                                                                                                                                                                                                                                                                                                                      |
| `VECTOR_MIN_SCORE`                                                            | no                  | `0.575`                                                       | Cosine below this is not relevant (calibrated on the sample)                                                                                                                                                                                                                                                                                                                                                                                                  |
| `VECTOR_MIN_GAP`                                                              | no                  | `0.05`                                                        | Scale-free vector gate: top cosine minus the median of the retrieved set                                                                                                                                                                                                                                                                                                                                                                                      |
| `KEYWORD_MIN_COVERAGE`                                                        | no                  | `0.5`                                                         | Keyword arm: share of the query's distinct terms a chunk must contain                                                                                                                                                                                                                                                                                                                                                                                         |
| `CHASE_MAX_ROUNDS`                                                            | no                  | `2`                                                           | Sent chases of one kind per speaker per event before a task replaces the next message                                                                                                                                                                                                                                                                                                                                                                         |
| `CHASE_MIN_INTERVAL_DAYS`                                                     | no                  | `7`                                                           | Days after the last sent message before the next chase is due                                                                                                                                                                                                                                                                                                                                                                                                 |
| `MAX_DRAFTS_PER_RUN`                                                          | no                  | `10`                                                          | Has no effect while writing messages is off (M3b): drafts one `speakers run` may write                                                                                                                                                                                                                                                                                                                                                                        |
| `EVENT_TIME_ZONE`                                                             | no                  | `Europe/Lisbon`                                               | Time zone event and slot times are written in, in drafts                                                                                                                                                                                                                                                                                                                                                                                                      |
| `GMAIL_LABEL`                                                                 | to start the inbox  | –                                                             | Admits mail: bodies read, triaged, linked. No default; must differ from the candidate label                                                                                                                                                                                                                                                                                                                                                                   |
| `GMAIL_CANDIDATE_LABEL`                                                       | to start the inbox  | –                                                             | Metadata only: nothing but headers is ever fetched. No default                                                                                                                                                                                                                                                                                                                                                                                                |
| `MAIL_TRANSPORT`                                                              | no                  | `gmail_api`                                                   | How mail is fetched: `gmail_api` or `imap` (see Two mail transports). Read-only on both                                                                                                                                                                                                                                                                                                                                                                       |
| `GMAIL_API_CLIENT_ID` / `GMAIL_API_CLIENT_SECRET` / `GMAIL_API_REFRESH_TOKEN` | to read Gmail       | –                                                             | The Google OAuth client, and the token `npm run gmail-auth` writes (`gmail.readonly`, no other scope). **Secrets**                                                                                                                                                                                                                                                                                                                                            |
| `IMAP_USER`                                                                   | for `tasks`         | –                                                             | **Your own Gmail address, needed on either transport**, whatever its name says: `tasks` refuses to run without it (mail that does not name you is a broadcast), the inbox and the daily mail pass tell you from a correspondent by it, and `ORGANISER_EMAIL` defaults to it. With `imap` it is also the login                                                                                                                                                 |
| `IMAP_APP_PASSWORD`                                                           | only with `imap`    | –                                                             | An app password. Nothing asks for it on `gmail_api`, except `inbox compare-transports`, which reads both ways. **Secret**                                                                                                                                                                                                                                                                                                                                     |
| `IMAP_HOST` / `IMAP_PORT`                                                     | no                  | `imap.gmail.com` / `993`                                      | The IMAP server (TLS). Only with `imap`                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `DRAFTS_FROM_NAME`                                                            | no                  | –                                                             | Has no effect while Gmail drafts are off (M4b): the display name on a draft's From                                                                                                                                                                                                                                                                                                                                                                            |
| `ORGANISER_NAME`                                                              | no                  | –                                                             | The organiser's name, for the activation form, the brief and the expense report. Unset, the outputs that need it say it is missing                                                                                                                                                                                                                                                                                                                            |
| `ORGANISER_EMAIL`                                                             | no                  | `IMAP_USER`                                                   | The organiser's address, for the same outputs                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `TELEGRAM_BOT_TOKEN`                                                          | for the bot         | –                                                             | From @BotFather. Also used by the daily run's notices. **Secret**                                                                                                                                                                                                                                                                                                                                                                                             |
| `TELEGRAM_OWNER_CHAT_ID`                                                      | for the bot         | –                                                             | The one chat the bot answers; `npm run telegram -- whoami` prints it                                                                                                                                                                                                                                                                                                                                                                                          |
| `TELEGRAM_RELAY_URL`                                                          | for the relay       | –                                                             | The relay Worker's `https` address (M10). The relay needs all three of these; `telegram relay on` refuses without them                                                                                                                                                                                                                                                                                                                                        |
| `TELEGRAM_WEBHOOK_SECRET`                                                     | for the relay       | –                                                             | 32 to 256 characters of `A-Z a-z 0-9 _ -`; also set on the Worker. **Secret**                                                                                                                                                                                                                                                                                                                                                                                 |
| `RELAY_DRAIN_TOKEN`                                                           | for the relay       | –                                                             | At least 32 characters: what this Mac drains the relay with; also set on the Worker. **Secret**                                                                                                                                                                                                                                                                                                                                                               |
| `MAIL_ITEMS_PER_EVENT_PER_RUN`                                                | no                  | `5`                                                           | The most new mail items one daily run adds to one event's proposal (1 to 30); the rest wait for the next run                                                                                                                                                                                                                                                                                                                                                  |
| `MAIL_STALE_DAYS`                                                             | no                  | `10`                                                          | The daily run warns, once a day, when no mail has arrived for longer than this                                                                                                                                                                                                                                                                                                                                                                                |
| `DECK_OUTPUT_DIR`                                                             | no                  | `private/deck/out`                                            | Where the event folders with the decks go (M12). Paths here are relative to the repository unless absolute                                                                                                                                                                                                                                                                                                                                                    |
| `DECK_KIT`                                                                    | no                  | `private/deck/kit.pptx`                                       | The design kit                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `DECK_KIT_SHA256`                                                             | no                  | the kit measured for M12                                      | The SHA-256 the kit must have; any other file is refused                                                                                                                                                                                                                                                                                                                                                                                                      |
| `DECK_PYTHON`                                                                 | no                  | `private/deck/venv/bin/python`                                | A Python with `tools/deck/requirements.txt`                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `DECK_SOFFICE`                                                                | no                  | `/Applications/LibreOffice.app/Contents/MacOS/soffice`        | LibreOffice                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `TRIAGE_START_MODEL`                                                          | no                  | `ollama:gpt-oss:20b`                                          | Ladder rung triage starts on (must be in `LLM_MODEL_LADDER`)                                                                                                                                                                                                                                                                                                                                                                                                  |
| `INBOX_DOCUMENT_SHARE_SENDERS`                                                | no                  | Google drive/docs notification senders                        | Addresses or `@domain`, comma-separated: mail from them is `document_share`, decided in code with no model                                                                                                                                                                                                                                                                                                                                                    |
| `INBOX_RELAY_SENDERS`                                                         | no                  | `notification@slack.com,notifications@monday.com`             | Platform senders (role `platform`) that relay a person's message: still sent to the model. Any other platform sender is decided in code, no model                                                                                                                                                                                                                                                                                                             |
| `TRIAGE_MAX_CHARS`                                                            | no                  | `6000`                                                        | Bound on the redacted text a triage prompt carries (cut from the end, with a marker)                                                                                                                                                                                                                                                                                                                                                                          |
| `INBOX_BODY_MAX_CHARS`                                                        | no                  | `20000`                                                       | The most of a body that is STORED, after normalisation (entities decoded, invisible padding and whitespace runs collapsed); a longer one is cut and marked `bodyTruncated`. New messages only: `inbox repair-bodies` applies it to stored ones                                                                                                                                                                                                                |
| `TRIAGE_MESSAGE_DEADLINE_MS`                                                  | no                  | `120000`                                                      | The most one message's triage may take across the whole ladder; then it is marked `failed` with the reason and the batch moves on (reported separately from validation failures)                                                                                                                                                                                                                                                                              |
| `INBOX_MAX_OUTPUT_TOKENS`                                                     | no                  | `12000`                                                       | A safety net against a runaway answer, not a cost control: the most output tokens (reasoning included) one triage or task-extraction call may write; a call cut off there is a failed attempt and retries. Set above the longest valid answer measured (9,107). At about 7 ms a token it fires near 89 s, just before `TRIAGE_MESSAGE_DEADLINE_MS`, so it stops a runaway only a little early and does not bound normal cost (median about 700 tokens a call) |
| `GMAIL_SWEEP_MAX_PAGES` / `GMAIL_SWEEP_PAGE_SIZE`                             | no                  | `20` / `200`                                                  | UIDs read per page, and pages per folder per poll: bounds a first backfill and a UIDVALIDITY re-sweep                                                                                                                                                                                                                                                                                                                                                         |
| `LLM_MAX_ATTEMPTS`                                                            | no                  | 2 × ladder length                                             | Total provider calls per structured call; must let every rung be reached (3 rungs need ≥ 5), else boot fails                                                                                                                                                                                                                                                                                                                                                  |

`process.env` is read only in `src/config/config.module.ts`.

### Health

- `GET /health/live` – 200 while the process is up (never touches MongoDB)
- `GET /health/ready` – 200 when MongoDB answers `ping`, 503 otherwise

## Test and quality

```bash
npm run test:unit      # no network, no mongod: schemas, decisions, drafting, the workflow suite in memory
npm test               # + integration: a real mongod (see below); needs the network ONLY on a cold cache
npm run verify         # typecheck + lint + npm test: what a "clean" claim means
npm run test:prepare   # download the pinned mongod now (idempotent), so a later run is offline
npm run build
```

### Test MongoDB binary: what needs the network

**The integration suite downloads a `mongod` (~80 MB) the first time, if it is not cached.** After
that, `npm test` needs no network. Nothing in the suite calls Ollama, Docker or a model: models are
scripted, and the embedder is stubbed. The `unit` project never starts a `mongod`.

Integration tests run a real `mongod` through `mongodb-memory-server`, **pinned to 8.0.4**
(`test/support/mongod-version.ts`, mirrored in `package.json` → `config.mongodbMemoryServer.version`;
a unit test keeps them equal). Keep the major in line with the Atlas tier you deploy on, and bump
both places together.

- **Where it is cached.** `MONGOMS_DOWNLOAD_DIR=/some/dir` chooses the directory. Without it, the
  installed library (11.3.0) also looks in `~/.cache/mongodb-binaries/` (where it was found here),
  so a machine that has run the tests before is warm.
- **Warm it deliberately:** `npm run test:prepare` (the library's own postinstall step: it reads
  the pinned version from `package.json`, and does nothing if the binary is already there).
  `npm ci` runs the same step.
- **Cache that directory in CI**, with the version in the key, e.g. GitHub Actions (there is no CI
  config in this repository yet, so this is the step to add, not one that exists):

  ```yaml
  env:
    MONGOMS_DOWNLOAD_DIR: ${{ github.workspace }}/.mongod-cache
  steps:
    - uses: actions/cache@v4
      with:
        path: .mongod-cache
        key: mongod-8.0.4-${{ runner.os }}-${{ runner.arch }}
    - run: npm ci && npm run test:prepare && npm run verify
  ```

- **Offline or air-gapped runners:** pre-populate `MONGOMS_DOWNLOAD_DIR`, or set
  `MONGOMS_DISABLE_POSTINSTALL=1` and `MONGOMS_SYSTEM_BINARY=/path/to/mongod` (same major).
- **How the "offline once warm" claim was checked** (2026-11-17, macOS arm64): with `HOME` pointing at
  an empty directory, `MONGOMS_DOWNLOAD_DIR` at a copy of the cached binary and
  `MONGOMS_DOWNLOAD_MIRROR=http://127.0.0.1:9` (nothing listens), `npx vitest run --project integration`
  passed (10 files, 243 tests), and `npm run test:prepare` found the binary and did nothing. With an
  empty cache directory and the same unreachable mirror, resolving the binary failed, because it tried
  to download. Re-check it the same way after changing the pinned version.

## Event planner (M1)

Given an event brief, the planner produces a validated timeline and checklist, persists them as
`Task` documents linked to an `Event`, and can be measured across models.

```
normaliseBrief (code) -> generateTimeline (model) -> generateChecklist (model)   [LangGraph StateGraph]
```

The model never computes dates and never invents ids: milestone dates come from the event date in
code (`src/agents/planner/timeline.ts`), and every task's `dueAt` is its milestone's date. LLM output
is validated by strict Zod schemas (`llm-schemas.ts`) that have no id, version or date fields.

### Ollama Cloud setup

There is no local model: one provider, Ollama Cloud (`https://ollama.com/v1`, OpenAI-compatible).

1. Create an API key at <https://ollama.com/settings/keys> (needs an Ollama account/plan).
2. Put it in `.env` (never commit it): `OLLAMA_API_KEY=...`. It is only required when a model call
   is attempted, so `npm test` and the unit suite need no key and no network.
3. List what your account can use: `curl -s https://ollama.com/api/tags -H "Authorization: Bearer $OLLAMA_API_KEY"`.
   Use the names it returns (e.g. `gemma4:31b`), not the `:cloud` suffix used by the local daemon.

### The model ladder

`LLM_MODEL_LADDER` is an ordered, comma-separated list of `provider:model` refs, cheapest first:

```
LLM_MODEL_LADDER=ollama:gemma4:31b,ollama:gpt-oss:20b,ollama:mistral-large-4
```

The default order comes from the first eval (`evals/report-2026-11-10.md`): `gemma4:31b` was the
fastest and most reliable, `gpt-oss:20b` is a cheap second opinion from a different model family,
and `mistral-large-4` is a last resort (slow: some calls hit the 60 s timeout).

On a validation failure the planner retries the same model once with the issues appended, then
moves to the next rung (`ATTEMPTS_PER_RUNG` = 2 calls per rung). `LLM_MAX_ATTEMPTS` is the total
number of provider calls; it defaults to 2 × the ladder length, and boot **fails** if it is too small for
every rung to be reachable (3 rungs need at least 5), naming the unreachable rungs. A ladder of one
means no escalation. The provider is an abstraction (`src/llm/model.types.ts`); only `ollama` is
configured, so adding a vendor is a new provider class plus an env-var change.

**Accepted consequence of a single provider:** all rungs share one failure domain. Climbing helps when
the _model_ is the problem (it cannot hold the schema), not when the _provider_ is. On an outage, an
auth failure or a queue that stays full, the run aborts with `ProviderUnavailableError`, writes
nothing and never touches the next rung; it is reported separately from `StructuredOutputError`
(validation failure) in logs and in the eval report.

`OLLAMA_MAX_CONCURRENCY` (default 3) is the provider's limit, enforced by one process-wide semaphore.
`LLM_PRICES` is a JSON map of model ref to `{inputPerMTok, outputPerMTok}` used only for cost
accounting; prices are never hard-coded.

> Ollama Cloud currently **ignores** schema-constrained decoding (`format` / `response_format`): the
> schema goes into the prompt and the retry policy is load-bearing. See `docs/m1-pr-description.md`
> for the probe, and `scripts/probe-format.mjs` to re-test it.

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

### Resetting the development database

```bash
npm run reset-dev-db
```

Drops the database named by `MONGODB_DB` and prints each collection and how many documents it held.
It refuses to run when `NODE_ENV` is `production` or when `MONGODB_DB` does not end in `_dev`, so
name your development database accordingly (e.g. `mug_agents_dev`). Indexes are recreated on the next
app start.

**The no-delete policy** (repositories expose no delete method; agents change state through status
fields) governs **agent behaviour and domain data**. It does not govern an operator's explicit reset:
this script lives outside `src/`, is not reachable from the app or any agent, and is a deliberate
human action.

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

| Action                     | Level                                                                        |
| -------------------------- | ---------------------------------------------------------------------------- |
| `draft_internal_note`      | auto                                                                         |
| `create_task`              | auto                                                                         |
| `plan_review`              | approve                                                                      |
| `send_external_message`    | approve (nothing sends yet: the entry exists so M4/M5 inherit it)            |
| `delete_anything`          | never                                                                        |
| `draft_speaker_message`    | never: writing messages is switched off (it was auto)                        |
| `chase_in_existing_thread` | never: the same switch                                                       |
| `thank_you_message`        | never: the same switch                                                       |
| `draft_external_message`   | never: **no implementation** (M4b is off; it was auto). Asking for it throws |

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

### Staged files: in transit, and retention

A file sent to the bot or the page waits in a staging folder until its proposal is answered. It is **a copy in transit,
not a fact**: the second exception to the no-delete rule, for the same reason as checkpoints. One difference: MongoDB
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
  [what the expense report guarantees](#what-the-expense-report-guarantees-today).
- **A second copy goes at once:** a staged photo or logo whose proposal was written, and whose stored copy is
  byte-identical, is removed by the next run. Only files staged before they were moved on Write are in that state.
- **The daily run removes what is due** and says what in its report; `npm run events -- staging-sweep` does the same
  step now. `npm run events -- unreferenced` lists every staged file, why it is there and when it goes.
- **Every removal is logged** in `private/staging-removed.jsonl`, before the file goes. A proposal still names its file
  afterwards, and whatever reads that path says "removed on <date> by the staging policy", or that the policy did not
  remove it.

## Retrieval over MUG's own history (M3)

Searches past event pages, posts, talk abstracts and notes, and suggests speakers with citations.
Retrieval only: no long-term memory store, no Speakers agent yet (see `docs/m3-pr-description.md`).

### Corpus and speakers

The corpus is files, not APIs: `corpus/sample/` (committed, **fictional**) and `private/corpus/` (the
real material, git-ignored). All real data lives under **one root, `private/`**, with the repository's tree mirrored
inside it (`private/corpus/`, `private/docs/`, `private/evals/triage/`, ...): `PRIVATE_ROOTS` in
`src/privacy/private-roots.ts`. Every command that writes real data refuses a destination outside it, `.gitignore`
ignores `/private/` and nothing else for real data (anchored: a stray `src/private/` is not ignored, and the guard
refuses it), and a test fails if the two disagree. Private-ness is a place, never a file name. Layout and the `manifest.json` format are in [corpus/README.md](corpus/README.md).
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

**Writing messages is off, since 30 December 2026.** `speakers run` calls no model and stores no text. It still works out
who is due what, prints it as **DUE, WRITE THESE YOURSELF**, supersedes drafts that no longer apply, and raises the tasks:
reach out, find contact details, call after too many chases. You write and send the message, then record it, so the next
chase is counted from it:

```bash
npm run speakers -- sent --speaker <id> --event <id> --kind chase_abstract --on 2026-11-16
```

A due message is printed by `run` and `list`; it does not become a task. Messages written before the switch stay in the
database (`show`, `sent <messageId>`, `approvals`). `--redraft` is refused. The switch is `draft_speaker_message` in
`src/approvals/autonomy.ts` (with the two rows under it); the writing code is kept and still tested. Everything below about
drafts, rounds, facts, greetings and approval describes that code, and applies when it is on.

**The agent never writes the first message to a speaker. You do, by hand, usually on LinkedIn.** Its job starts once a
conversation exists: it replies, chases and thanks. An `idea` speaker at T-6w becomes a task for you ("Reach out to
<name> about <event>", carrying a suggestion: who, why now, where to reach them), never a draft; you then record what
you wrote with `speakers sent --kind invitation` (which sets them `invited`) or set `invited` yourself. There is no
first-contact approval row: it is structural. No code path can produce a message to a speaker who has no prior sent
message for any event (the types, `decideActions` and the store each refuse it; `speakers-no-first-contact.test.ts`).

**How a message reaches a speaker (delivery).** Read from what we know now, never stored as a preference. A speaker has `emails` (may be empty, lower-cased, unique across speakers) and `handles` (`linkedin`, `whatsapp`,
`other`); a speaker with handles and no email is the normal first state. `decideActions` decides only WHAT is due and
knows nothing about channels. Afterwards `chooseDelivery` reads what we know now: an address -> `email` (a draft, as
always); no address but a handle -> `manual:<handle>`: the SAME drafted text is stored with channel `linkedin` /
`whatsapp` / `other`, plus a task "Send to <name> on <channel>" (closed when you mark the message sent or it is
superseded); nothing at all -> no draft and one task "Find contact details for <name>". The draft cap counts only what
can actually be drafted. Chase rounds and intervals are the same on every channel, so nobody is chased forever.

On manual channels nothing reads replies: record them yourself. `speakers sent <messageId>` (or `speakers sent
--speaker ... --kind ... --on <date>` for something you sent outside the system, stored with the speaker's current
channel) starts the chase clock; `speakers status --set` records what happened. When someone replies by email,
`npm run inbox -- link <messageId> --speaker <id> --event <id> --adopt-address` also records the sender's address on the
speaker, so their next message is an email draft. Without `--adopt-address` nothing about the speaker changes, and the
agent never writes a speaker's identity fields. Seed `handles` in `speakers.seed.json`.

**Two ways an address gets on a speaker, and the record says which.** `seeded`: you typed it in the seed file's
`emails` because you know it (a claim). `adopted`: `--adopt-address` read it from the From of a message you linked
(evidence). `emailSources` keeps one entry per address and source, with the date and, for adopted, the message.
Both pass the same check (a valid address, lower-cased; the seed also refuses reserved domains). A seeded address
that another speaker already has is a **conflict**: `seed-speakers` prints it, changes neither speaker, and exits 1.
Taking an address out of the seed removes it, unless it was also adopted. **Nothing a model produces ever becomes an
address**, by either path (`test/unit/speaker-emails-writers.test.ts` fails on any other writer). After seeding
addresses, `npm run inbox -- relink --dry-run` shows what they would link.
Existing databases: `npm run migrate-speaker-contacts` (once; moves `email` into `emails`).

Runs the speaker pipeline for one event: knows who is at which stage, decides what is overdue, drafts
the messages, and stops for approval where the autonomy table says so. **It sends nothing.** There is no
email channel before M4: drafts land in the `messages` collection, and you copy them out.

**The pipeline is only as current as what you have told it.** Nothing reads an inbox yet, so the agent
cannot know that a message went out or that someone answered. Two commands tell it:

```bash
npm run speakers -- sent <messageId>                                  # you sent it: chases count from now
npm run speakers -- sent --speaker <id> --event <id> --kind invitation --on 2026-11-01
                                                                      # you sent it outside this system
npm run speakers -- status <speakerId> --event <id> --set confirmed   # what happened (guarded)
```

A send you did without a draft here is recorded with `sent --speaker … --kind … --on <date>`: a message
already `sent`, with no text, `sentBy: recorded:<name>`, dated `--on` (chases measure from that date).
Recording the same send again changes nothing (an explicit `--round` makes the natural key the check;
otherwise a recorded send of the same kind on the same day is the same send), and it is refused if a
draft of that kind is still waiting (mark that one instead).

Until a draft is marked sent, nothing is ever chased because of it, and an `invited` speaker whose first message was never recorded is not chased at all. A `sent` repeated after a crash
finishes the status step it missed. Marking an invitation sent moves
the speaker `idea → invited`; marking a thank-you sent moves `slides_received → thanked`.

```bash
npm run speakers -- run --event <id>          # who is due a message, and the tasks (no model while writing is off)
npm run speakers -- list --event <id>         # speaker, status, last sent, next action, then the messages
npm run speakers -- list --event <id> --all   # ... including superseded and rejected drafts
npm run speakers -- show <messageId>          # one draft, readable, to copy out
npm run speakers -- candidates --event <id> --topic "change streams"   # M3's suggestSpeakers
npm run approvals -- list                     # first-contact drafts wait here
```

`run` and `list` take `--now <ISO>` to see the pipeline as of another day. A second `run` the same day
writes nothing and calls no model. A `run` while a first-contact request is still unanswered retires
that request (`expired`) and asks again with the same drafts, so chases for other speakers are not held
up.

### How it decides

The code decides what to do; the model only writes text. `decideActions`
(`src/agents/speakers/decide.ts`) is a pure function of the speakers' statuses, the messages already
in the database, the event date and today. No model, no I/O, no clock of its own. Days are UTC calendar
days relative to the event day:

| Status                | Trigger                                                   | Message                               |
| --------------------- | --------------------------------------------------------- | ------------------------------------- |
| `idea`                | T-6w reached, before the event day                        | a **task** for you, never a message   |
| `invited`             | your first message recorded sent, 7 days since the last   | `chase_reply`                         |
| `confirmed`           | T-4w reached                                              | `chase_abstract`                      |
| `confirmed`           | T-3w reached, the talk's `aboutTheAuthor` / `photo` empty | `chase_bio` / `chase_photo`           |
| `abstract_received`   | T-3w reached, bio / photo empty                           | `chase_bio` / `chase_photo`           |
| `abstract_received`   | T-1w reached                                              | `chase_slides`                        |
| `slides_received`     | the day after the event                                   | `thank_you`                           |
| `declined`, `thanked` | –                                                         | nothing; unsent drafts are superseded |

**A reply pauses everything.** When the inbox has linked a message from a speaker to the event
(`speakers.perEvent[].lastInboundAt`), nothing more is drafted for them, no chase-limit task is raised, and unsent
chases are superseded, until you act: send something (a recorded send counts) or change their status.
It does not depend on triage: a reply the machine could not classify is still a reply. See [Inbox](#inbox-m4a).

A second chase of a kind needs the previous one marked sent and 7 days elapsed. Messages are only
drafted up to T-4d, so every due date can give 3 days' notice and still fall before the event; from
T-3d to the event day an item still missing becomes the "call them" task, and after the event nothing
is chased. A draft rejected at review blocks that kind until a human acts (see below). An unsent draft that no longer
applies (the status moved on, the bio arrived) becomes `superseded`; nothing is deleted.

### Rejecting a draft is not a dead end

Rejection means the same here as in the planner: nothing from the rejected proposal is applied, the
reason and the time of the decision stay on the draft (`rejectionReason`, `rejectedAt`), it is never
edited or deleted, and an explicit human act produces a **new** draft (a new round) with a new approval
request on the same thread. Until you act, the kind is held, and
`list` says how to act. Two ways to act:

- **Reset the speaker's status after the rejection** (`status --set …`): `declined`, then `idea`, then `invited` once you
  have written again. A status change dated later than `rejectedAt` earns a new round.
- **`npm run speakers -- run --event <id> --redraft <kind> --speaker <id>`** for the cases where the
  status cannot be reset (a confirmed speaker's chase). It is a flag on `run`, not a separate command,
  because `run` is the only command that calls a model. It goes through the same table and guards as a
  scheduled message (the kind must apply to the speaker's status today, bio/photo must still be
  missing, the draft window still closes at T-4d) and says why when it is refused.

Rewording a draft is therefore: remove it in `approvals edit` (or reject the request), then `--redraft`.
A stored draft is never edited, so what was reviewed is what exists.

### Chase policy

- `CHASE_MAX_ROUNDS` (2) sent chases of one kind per speaker per event. When the next one would be due,
  the agent writes no message and creates one task instead: "Call <speaker> about the abstract — 2
  chases unanswered".
- `CHASE_MIN_INTERVAL_DAYS` (7) after the last **sent** message.
- `MAX_DRAFTS_PER_RUN` (10): a backlog (a wrong clock, a stale event) is cut, oldest due first; the rest
  come up on the next run.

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

### Facts are never the model's

Dates, times, venue, agenda slot and due dates come from the event record. The model is given
`{{placeholders}}` and what they mean, never the values. Its answer is refused, and retried by the
model ladder, if it writes a date, weekday, time, year, email address, link, amount of money or the
venue itself, or drops a required placeholder. Code then fills the placeholders, and the draft records the
facts it used (`messages.facts`). Due dates give at least 3 days' notice. Retrieved corpus text (the
speaker's own past abstracts and the venue's host notes, public scope) is fenced and declared reference
only, and the drafting call has no tools.

### How a speaker is greeted

Drafts greet the speaker by `preferredName` when a human recorded one on the speaker (it can be set in
`speakers.seed.json`, or on the speaker document), else by the full `name` exactly as stored. **No code
splits or shortens a name**: names do not divide into first and last the same way across cultures, so
there is no "first name" slot. The recipient shown in a review, in `show` and in task titles is always
the full name; `preferredName` only affects the greeting. The agent never writes it (the
forbidden-fields checksum includes it), and a test fails if `src/` ever calls `split` on a name.

### What approval means while nothing sends

`approved` means "send this now"; `draft` means "written, not reviewed" (or not needing review). That is
the whole ceremony. A first-contact draft cannot be marked sent until it is approved. In
`npm run approvals`, `approve` approves every draft in the request, `reject --reason` rejects them all,
and `edit` takes the `show --json` payload with drafts **removed**: the kept ones are approved and the
removed ones rejected. An edit cannot reword a draft or change its recipient.

### What the agent may write

`messages`, `tasks` and `speakers.perEvent[].status`, nothing else. It never creates a speaker, never
changes a speaker's name, email, bio or photo, and never touches an event's date, venue or agenda. A
test compares those fields before and after a run.

### Trajectory evals

```bash
npm run eval:speakers
```

Nine scenarios on a frozen clock with a scripted model (behind the real validation and ladder): never
replies, confirms late, declines, the event moves closer, the clock jumps a month, resume
mid-approval, slides never arrive, four speakers through the whole timeline, and an abstract chase
that only falls due in the closing window. Writes `evals/speakers/report-<date>.md`. They also run in `npm test`.

**Senders with no role.** `inbox poll` ends with them, and `inbox contacts --no-role` prints the same on demand. A role
is proposed only from evidence (every other participant in the sender's threads has it; another contact at the same
domain, public mail providers excepted; the model gave the same intent to three or more of its messages) and only when
the signals agree. Nothing is ever assigned automatically: run `set-role` or `import-roles`.
Roles live in the database. `inbox export-roles [--file <path>]` writes them as a file when one is needed (default
`private/inbox/roles.json`); a file is never kept in sync by hand. `inbox import-roles --file <json>` is a dry run by
default: it shows the roles it would add, every stored role it would **change** (old -> new) and what is unchanged,
and writes nothing. `--write` adds roles; changing a role already stored also needs `--overwrite`, and without it
those entries are skipped and listed.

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
  schema. Nothing downstream reads a raw body. What leaves the machine is in [docs/data-handling.md](docs/data-handling.md).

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

### Two mail transports (M11)

`MAIL_TRANSPORT=gmail_api` (the default) or `imap` in `.env`. Changing it takes effect at the next run; nothing in the
database moves, and changing it back is the same. Everything after the fetch is the same code and is not told which one
delivered a message. How it works, what the first run after a switch reads and what it costs, and the seven fields the
transports give differently: [specs/M11-mail-transports.md](specs/M11-mail-transports.md).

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
[writes no messages](#speakers-agent-m3b) either.

The code is kept, not deleted, in [`parked/drafts/`](parked/drafts/README.md), with its tests, which still run. It is
outside `src/` because it holds an `APPEND`, and the test above allows none there. Nothing in `src/` or `scripts/` can
import it (tested) and no build includes it. Its README says how it worked and what turning it on again takes.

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

## The event record (M5)

One structured place holding what an event is, filled once, which every later milestone reads from. It **replaces**
the Word file the organiser used to keep: `event brief` renders the record as that document, and everything
downstream (the activation form, the Luma listing, the posts, the closing form) will be produced from the record,
never edited in place. If an output is wrong, the record is corrected and the output produced again.

```
npm run event -- show <id>        # the whole record; first, the activation form's questions, in the form's order
npm run event -- brief <id>       # the record as the event document
npm run event -- missing <id>     # each output blocked (by what, whose work), ready (timing as guidance) or done;
                                  # nothing for a cancelled event, only what is owed after one that is over
npm run event -- produced <id> --what activation_form [--on YYYY-MM-DD]   # records an output as done (a post: --url)
npm run event -- handover <id> --what announcement --file <text> [--image <file>]   # its text exists, not published
npm run event -- import --file <doc.docx> --title "..."   # an event is born as a document (or --event <id> to fill one)
npm run event -- set <id> --field <path> --value <v>
npm run event -- venue <id> --name ... --address ... --capacity ... [--source "..."]
npm run event -- intake --event <id> [--kind speaker|venue] < pasted.txt
npm run event -- suggest <id>     # values for empty fields from the mail linked to the event
npm run event -- photo --event <id> [--speaker <id>] --file <path> --source "sent on LinkedIn"
npm run event -- deck  --event <id> --speaker <id> --file <path>
npm run event -- run-of-show <id> [list | add | reorder | assign | remove]
npm run event -- outcome <id> --attendance n --went-well "..." --went-badly "..."
npm run event -- receipts <id> --dir <folder of receipt PDFs> --date-order dmy
npm run event -- expense <id> [list | form | check --form <filled.xlsx> | accept | set ... | add ... | remove --at n]
```

**Never a form you fill in; always a proposal you confirm.** Every write shows the value beside the exact text it came
from and waits for a yes, field by field, at the terminal (also when the pasted text arrives on stdin). Without a
terminal every proposal is printed and nothing is written. There is no "yes to all". Receipts are the exception, by
design: they produce a finished draft you review as a table, not a questionnaire (below).

### Where each field comes from

Three source documents, named here so the next person can check a field against its origin. **A** is the MUG New
Event Activation Form (monday.com; only its first page was reachable, so the schema stays open to the rest). **B** is
the organiser's own event document. **C** is the non-employee expense report.

| Field                                                           | Source        | Notes                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| organiser name, email                                           | A, C          | config (`ORGANISER_NAME`, `ORGANISER_EMAIL`, default `IMAP_USER`): the same every event                                                                                                                                                                                               |
| `city`                                                          | A             |                                                                                                                                                                                                                                                                                       |
| `date`                                                          | A, B          | the start instant; the document gives day and month, the year is chosen at import, never assumed                                                                                                                                                                                      |
| `startTime`, `endTime`                                          | B             | local time in `EVENT_TIME_ZONE`                                                                                                                                                                                                                                                       |
| `capacity`                                                      | A             | "expected size", **with its source** (a linked message and sentence, pasted text, or you)                                                                                                                                                                                             |
| `coHostOrganisationIds`                                         | A, B          | "a collaboration with another user group or company"; empty is "no"                                                                                                                                                                                                                   |
| `venueOrganisationId`                                           | A, B          | the venue's **name and address live on the organisation**, the one place they are kept                                                                                                                                                                                                |
| `venue.mode`                                                    | A             | a venue, `Virtual` or `TBC`                                                                                                                                                                                                                                                           |
| `venue.contactId`, `venue.arrivalTime`                          | mail (§5.2)   |                                                                                                                                                                                                                                                                                       |
| `listing.headline`, `description`, `outro`                      | B             | the outro is the free text after the details, confirmed line by line                                                                                                                                                                                                                  |
| `listing.foodProvided`, `free`                                  | B             | "Food & Drinks Provided", "Register now — it's FREE"                                                                                                                                                                                                                                  |
| `listing.registrationRestricted`, `registrationNotice`          | B             | the restriction, and its wording verbatim                                                                                                                                                                                                                                             |
| `listing.registrationUrl`, `speakerFormUrl`, `communityPageUrl` | B             |                                                                                                                                                                                                                                                                                       |
| `speakers[].speakerId`                                          | B             | the PERSON is the `speakers` document; their name and LinkedIn are read from there, never copied                                                                                                                                                                                      |
| `speakers[].affiliation`                                        | B             | the "Name – role at Company" line; per event, since roles change                                                                                                                                                                                                                      |
| `speakers[].language`, `title`, `abstract`, `durationMinutes`   | B             | per talk: one person gives different talks                                                                                                                                                                                                                                            |
| `speakers[].aboutTheAuthor`                                     | B             | the **published** bio, verbatim. Not `speaker.searchSummary` (see below)                                                                                                                                                                                                              |
| `speakers[].photo`, `deck`, `photos[]`                          | the organiser | files you supply; never fetched. A phone's HEIC is converted to JPEG, the original kept beside it                                                                                                                                                                                     |
| `runOfShow[]`                                                   | B             | ordered segments; `runBy` is a co-organiser **contact** (the person, so a later role change does not alter a past record), or `organiser: true` (you, resolved from `ORGANISER_NAME` / `ORGANISER_EMAIL`, never a contact; `--run-by-me`), free text only for someone not in contacts |
| `runOfShow[].presenter`                                         | B             | the host talk's presenter: a host presenter is not one of the event's speakers                                                                                                                                                                                                        |
| `outcome`                                                       | closing form  | filled after the event; absent before it is a normal state                                                                                                                                                                                                                            |
| `expenses[]`                                                    | C, receipts   | from an accepted receipts draft: merchant, amounts and discount lines exactly as printed (below)                                                                                                                                                                                      |

Whether a speaker is confirmed is their `perEvent` status for the event, never a flag on the record. LinkedIn has one
home, `speaker.handles.linkedin`. The speaker's own `searchSummary` (renamed from `bio` in M5) is the organiser's
summary used to find speakers; it is never published. `photoUrl` was removed: a photo is a file on the event, with its
source in your words, because where it came from decides whether it may be published.

### Importing the document

`import` reads the .docx **in code**, deterministically, and calls no model (a test holds it to that: nothing the import
reaches imports the LLM layer). It proposes every field it can fill, each a verbatim span of a line of the document,
and ends with **every line it could not place**: a line with nowhere to go is a field the schema lacks. A title the
document writes two ways is offered as a conflict and never resolved for you; a day with no year is offered with each
candidate year and its weekday.

### Models: exactly three places

`intake` (pasted text), `suggest` (mail already linked to the event, redacted as triage sees it) and `receipts` (the
receipt's text, with the customer block masked). Nowhere else (`test/unit/event-model-boundary.test.ts`). Each value a model returns must be a verbatim span
of its source: whitespace may differ, case may not, and a value that fails is refused. A field the source does not hold
comes back empty. No model ever supplies an email address.

### Hard rules

- **Bank details are never stored.** An IBAN (checked by its checksum) or a labelled SWIFT or account number is
  refused by the event schema, in any field, and a test fails if any tracked file holds one. The expense form's
  wire-transfer details are typed into the form when it is sent, and nowhere here.
- **Nothing is fetched from the web.** A photo or a deck is a file you give; a URL is refused.
- **Files live under `private/events/<eventId>/`**, checked by the same write guard as every other private file.

### A value without a source is visible

`capacity` carries where it came from: the linked message and the sentence that states it (`suggest`), the pasted span
(`intake`), or you (`venue --capacity`, with `--source` in your words). A number with none, such as one stored
before M5, shows as "NO SOURCE" in `show` and is listed by `missing`; `suggest` offers to replace it with a value the
mail states, and you confirm. The planner's expected-attendees estimate is labelled as such and never overwrites a
capacity with a better source.

### Expenses: copy, do not interpret

`receipts` reads each receipt PDF in a folder: its text layer (macOS PDFKit), or, for a photographed receipt with none,
OCR (macOS Vision), which is flagged because OCR misreads. A PDF that does not say it is an invoice or a receipt is a
flagged row and never sent to the model. The model points at text; code keeps only what is verbatim on the receipt.

**A finished draft, not a questionnaire.** `receipts` asks nothing. It derives every field and prints one table: each
line's date, merchant, description, category, amount, reimbursable yes/no, the receipt file, and the rule or printed
line that set the category, with flags marked (`!n`, listed under the table). The draft is kept at
`private/events/<id>/receipts/draft.json`; nothing reaches the record until `expense <id> accept`, which writes exactly
that draft (and refuses a receipt file that changed since). You correct what is wrong afterwards:
`expense set --at n --field date|merchant|description|category|amount|currency|no-receipt-reason --value "..."`,
`expense add ... --no-receipt-reason "..."`, `expense remove --at n`. Reimbursability is not the tool's business: every line it writes is reimbursable, a correction
leaves it as stored, and you set a line otherwise in the database directly. `expense list` also names the receipt files
kept for the event that no line points to, so they never pass for evidence.

- **Derived:** the date by `--date-order`; the category from printed words (`categoryOf`): a ride from its item names,
  a supermarket from the merchant, a restaurant from the merchant or its items. "Other Expenses" is never derived.
  The description is the one field the model writes, from the item names only (no merchant, customer or amounts), in
  the form's style: "snacks, soft drinks and beer", "pizzas", "taxi". The item names serve the description only.
- **Descriptions are stable.** A description is pinned to the receipt file's bytes (sha256) the first time it is
  written, in `private/events/<id>/receipts/descriptions.json`: reading the same receipt again gives the same words,
  whatever the model would say today. A receipt already in the record keeps the recorded description; a new draft never
  rewrites it. **At most eight words**, enforced: a longer answer fails validation and is retried, and a model that
  cannot keep to it gives no description (flagged), never a long one.
- **One receipt, one line, the printed total.** A receipt is never split, and nothing is recomputed from the item
  lines: no sums, no discounts, no VAT. The only sums are the form's own two totals, reimbursable and not, computed
  from the lines.
- **Flagged, never asked:** a receipt that cannot be read; a category no printed word determines; a date
  `--date-order` cannot resolve; a receipt already in the record.

- **The merchant is the fiscal name as printed** (the "S.A." or "Lda" on the receipt), **except a ride, by rule**
  (`formMerchant`): a ride invoice is issued in the driver's company name, which changes with every ride, so a travel
  receipt that prints a ride platform's name (Bolt, Uber, FREE NOW, Cabify) shows the platform on the form, and the
  printed legal name is kept on the line as the receipt's own value (`receipt.merchant`). Never retyped.
- **Discount lines are copied, never applied**, whatever their size. Nobody reasons about what a discount "really"
  covers.
- **Dates are parsed by an explicit order** (`--date-order dmy`; `YYYY-MM-DD` needs none), never by guessing which
  number is the day. They are stored ISO; the form's MM/DD/YY exists only in `expense form`.
- **Totals are computed** (reimbursable, non-reimbursable, per category); there is no field to type one into.
- The form's rules are quoted in the code, typo included: travel "Limited to taxi, train or bus" (anything else is
  flagged) and other expenses "Must have been preaproved via the Event Activation Form" (a warning). Neither decides
  reimbursability.

#### What the expense report guarantees today

Four rules are specified. **One is built; three are not.** Their one place is `src/events/expense-guards.ts`: `expense
form` asks there, and `produce`, when it is built, asks there too.

| Rule                                                              | Holds today                                     |
| ----------------------------------------------------------------- | ----------------------------------------------- |
| Every row has its receipt, or a recorded reason why there is none | **yes**: `expense form` is refused otherwise    |
| Every receipt has a row                                           | no: orphans are listed, and nothing is refused  |
| The merged PDF's pages are in the order of the rows               | no: nothing merges the receipts yet             |
| The rows sum to the stated total                                  | no: `expense check` reports it, nothing refuses |

The last three guard the `produce` step (`specs/M6-telegram-intake.md`), which does not exist yet.

"Its receipt" is the file, in the event's own folder: a line that names a file no longer there is refused too. Cash and
lost receipts are real, so a line can say why it has none: `expense add` needs `--no-receipt-reason "paid cash, no receipt
issued"`, and `expense set --field no-receipt-reason` puts one on a line already there. The reason is shown wherever the
line is: `expense list` and `form`, `event show`, the page. A line stored earlier with neither is still read and listed,
marked `NO RECEIPT, and no reason recorded`, and `event missing` holds the report as blocked until it is put right.

`expense check --form <filled.xlsx>` reads a filled form in code and reports where it differs from what the receipts
say: the record, and the draft not yet accepted (a receipt in both counts once, as the record's). It changes nothing.
It reports a merchant spelled differently; a date cell that holds another day, in every row, in "EXPENSE DATES"
From/To and beside the signature, saying when day and month are exchanged (04/11 typed into the MM/DD/YY column is
11 April); one form row the record holds as two lines; a description, a column or a currency that differs; the form's
NON-REIMBURSABLE and REIMBURSABLE AMT. against the totals computed from the receipts; the template's sample rows
(TELEPIZZA 300 and BOLT 20, dated 1 January), which are reported and never imported; and a filled row whose
description is one of the template's sample PHRASES, word for word ("TAXI TO THE VENUE"); a single common word such as
"PIZZAS" is anyone's wording and is not flagged. The old
expense template, with its wire-transfer block, is not used.

### Migrating stored speakers and events

`npm run migrate-speaker-m5` (a dry run; `-- --write` to apply) renames `bio` to `searchSummary` and removes
`photoUrl`, reporting each. Run it before anything reads speakers. A seed file must use the key `searchSummary`.
`npm run migrate-event-m5` wraps a bare-number `capacity` as `{ value }`, with no source: nothing says where an old
number came from, and inventing a source would make it look authoritative.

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
  pipeline's own transitions), their talk length and language, and any email address or phone number in the note. Talk
  titles, abstracts, bios and listing text are never taken from a note: they come from the speaker's own words
  (`event intake`).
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

## The local page and the provenance ledger (M7)

`npm run start:build` serves the event record at **http://127.0.0.1:3000**, on this machine only (to keep it running,
see [Left running](#left-running-launchd-and-one-status-command)): the app listens on 127.0.0.1 and nowhere else
(checked at startup), refuses any other Host name (DNS rebinding), and accepts a write only from the page itself, as
JSON (a chat that calls the [one route](#from-produced-to-published) open to it sends the page's `Origin`). Screens: events (past and future, readiness in one line), one event (every value beside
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
- **Every write declares its source, or is refused.** The events, organisations and (M8) speakers repositories record each changed
  value in `record_changes` with what it came from. A command you run records itself as typed (the command line);
  the importer records the document's paragraph and line; a note records the words of it each value came from.
  Nothing written before M7 is given a source after the fact.
- Before the first M7 run: `npm run migrate-telegram-notes -- --write` copies M6's pending notes into the queue.

## From produced to published

An output that leaves the system (the announcement post, a speaker's post, the Luma page) has a stage between "can be
produced" and "published": its text and any image exist, and nothing has gone out. That stage is `produced`, and it is
the handover to a chat. In the record it is `handovers`; the older `produced` list still means done.

```
blocked -> ready -> produced -> done                      a post: produced once
blocked -> ready -> produced -> live <-> outdated         the Luma page: created once, then updated
```

- **A generator hands over** with `Publications.handOver` (or `event -- handover`): the text and the image are copied to
  `private/events/<id>/outputs/`. Refused while the output is blocked, and once a post is published. No post or listing
  generator exists yet; this is the call it makes when it finishes.
- **What waits, across all events**: `GET /api/waiting` answers `{ items: [...] }`, soonest event first. Each item has
  `eventId`, `event`, `date`, `output` (`announcement`, `speaker_post`, `listing`), `speakerId`, `speaker`, `state`
  (`produced` or `outdated`), `text`, `textPath`, `image` (absolute paths), `producedAt`, `url`, `changed`, `problem`.
  A `produced` listing with something in `changed` was written before a fact changed: its text is stale.
- **It is out**: `POST /api/events/<eventId>/published` with `{ output, url, speakerId?, at? }` (`speakerId` for a
  speaker post, `at` an ISO time, now by default). It needs `Content-Type: application/json` and
  `Origin: http://127.0.0.1:3000`, as every write does. The answer is `{ written, what, state, url, at, changed }`.
  Calling it again changes nothing; another URL replaces a wrong one.
- **That route is the exception, and is not to be widened.** It has no proposal because the organiser has just said yes
  in the chat, and a wrong call can only put a bad URL on something already published. Dates, speakers, organisations
  and venues go through a proposal.
- **From the phone**: "the February announcement is published, https://..." to the bot does the same, at once. It is read
  in code. If it does not name exactly one output, the bot asks and writes nothing.
- **The daily digest** ends with a line of counts when anything waits ("2 posts waiting to publish · Luma page not created
  yet", or "Luma page out of date"), and has no such line otherwise.

**When the Luma page is out of date.** The facts its text was written from are kept with it, and compared with the record
at every read (`src/events/listing-facts.ts`): nothing has to remember to flag it, and a fact changed back makes it
`live` again. The facts are: title, date, start and end time; the venue (or online), its name and address; each
co-host; the listing's headline, description, closing text, free entry, food, registered-people-only, registration
notice, speaker form and community page links; and for each **confirmed** speaker, that they are on it, their name,
affiliation, talk title, abstract, about the author, language, duration, LinkedIn and photo. Not the registration link
(it is the page), capacity, city, deck titles, run of show or notes. After the event the page is `done`.

## A note can say something is no longer so (M8)

"Lisbon JUG is not co-hosting February any more", "the venue is no longer NORVELA", "Basil dropped out": the bot
proposes the removal, shows everything that goes with it, and writes nothing until Write. Spec:
`specs/M8-retractions.md`.

- **The model says what, code says whether.** The note's reading reports retractions in their own list
  (`no_longer`: the field, the name, the words that say so), never as a field to add. The words must hold a word from
  a closed list (not, no longer, any more, dropped out, pulled out, withdrew, cancelled, fell through, is off, won't,
  can't make it, isn't, aren't, out of), or it is not taken, and the bot says so.
- **Only what THIS event holds**: a co-host or the venue by name or alias, a speaker by full name or a first name only
  one of them has (two Jeffs: asked). A retraction never creates an organisation or a speaker; naming something the
  event does not hold is said, and nothing is proposed.
- **What goes with it is shown first.** A co-host leaves the list (the organisation stays). A venue's link goes with
  its contact and arrival time; physical becomes TBC; its capacity is offered as its own item, saying where it came
  from. A speaker is declined for the event through the pipeline's own table (refused from `slides_received` or
  `thanked`); their talk, documents and files stay, they are left out of the brief, listing, posts, run of show and
  deck, readiness skips them, and drafts waiting for approval are listed with the command that rejects them. An output
  already marked produced gets a warning. Each notes line naming it is offered whole, never edited.
- A value held for a negation (`[Added] [No longer] [Neither]`) answered **No longer** is the same retraction; a single
  value (a date, a capacity) is not removed by a note, and the answer names the command that does
  (`npm run event -- set <id> --field capacity --clear`). A co-host list **Replaces** shows each co-host that goes as
  its own line.
- **Nothing deleted.** Every removed value goes into the ledger with its `before` and the words that removed it; the
  page shows "removed 16 Dec by a note: "…" (was: …)" instead of a bare "(empty)". **Speakers are in the ledger now**:
  every write to a speaker declares its source (the Speakers agent, the inbox linker, a typed command, a note, a seed)
  or is refused.

## Mail proposes, once a day (M9)

Mail is a third producer into the same queue as notes and receipts: proposals from mail appear in Telegram and on the
page with the same buttons. A fact from a mail linked to an event is offered **only where an output waits on it**
(the activation form, the listing, the posts, the deck, the MC script), on one proposal per event, with the sender,
the date and the sentence. Write writes what is ticked and **declines the rest**: a declined value is never offered
again. A value next to "no longer", "unable", "won't"… is asked first, as in a note. Machine notices, Slack relays and
mail about events that have passed are not read. Spec: `specs/M9-mail-producer.md`.

```bash
npm run mail -- report --include-past   # what it WOULD propose; stores nothing (private/reports/mail-<day>.md)
npm run mail -- enable                  # after reading the report
npm run daily                           # poll, relink, the mail pass, a report in private/daily/<day>.md
npm run daily -- install --at 07:00     # launchd on this Mac: the daily run, the bot and the page kept running
npm run daily -- digest on              # also a digest of each run to Telegram; `digest off` stops it
```

The daily run is silent when there is nothing. It writes to Telegram only to say it failed, or that **no mail has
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

The digest (the `daily.digest` setting, off until `digest on`) is three or four lines of counts per run: new mail,
tasks raised, how many linked to events, how long since mail last arrived, and proposals made. Never the report,
which stays in `private/daily/`. A failure heads it in capitals (and the supervisor still tells it); stale mail is
its loud line, which then counts as that day's stale notice.

## The event deck (M12)

`deck.pptx` and one image per slide, made from the MongoDB design kit and the record: the intro, the opening (solo, or
joint with the co-host's logo), one slide per talk, the closing. Nothing is designed and no model is used. Spec:
`specs/M12-deck.md`.

```bash
npm run deck -- check <eventId>               # what each slide is blocked on; writes nothing
npm run deck -- build <eventId>               # the event's folder under DECK_OUTPUT_DIR (a private local one by default)
npm run deck -- build <eventId> --out <root>  # under another assets root, for this run
npm run deck -- prove                         # does LibreOffice draw the kit's fonts at their measured width?
npm run events -- organisation-logo <orgId> --file <svg|pdf|png|jpg> [--for light|dark]   # or send it to the bot, below
npm run event -- set <eventId> --field speakers.<id>.displayTitle --value "..."   # when a title does not fit
```

It is rebuilt whole on every run, so a later link or speaker is picked up by running it again. A slide on which the
kit's own text still shows is made, reported as blocked, and its image has `NOT-READY` in the name. Talks are numbered
by the run of show; send the bot "talk 2, speakers Ana Ferreira and Bea Two" to say who gives one. If a file there is not as the generator left it, it **stops and writes nothing**; `--overwrite` goes
on and keeps a copy. `npm run daily` rebuilds every
upcoming deck and reports what is blocked; a missing photo is reported once, not every morning.

The folder is `YYYYMMDD MUG - partners - venue`, named from the record and found by its date alone, so it can be renamed.
A speaker's photo comes from you: send it to the bot with the note about them as its caption. Nothing is fetched.

An organisation's logo is sent the same way, with "<organisation> logo" as the caption of the same message; as a file it
stays as it is. A name that is not stored exactly is asked about, closest first, and no organisation is created from it.
The logo is fitted whole in its place, never stretched or cropped; a square one is said not to fill it.

An SVG, or a PDF of one page, is drawn to a transparent PNG 2400 pixels on its long side, and kept beside it. It is drawn by
macOS (AppKit, and the receipts' PDFKit) in a sandbox with no network and none of your files. An SVG with a script, XML
entities or a reference out of the file is refused, and so is an EPS. A logo has **two versions**, for light and for dark
backgrounds: send each in its own message. Add "for light background" or "for
dark background" to the caption (or "on dark", or "для тёмного фона"): it is saved with no question unless the picture's
own luminance says the other. A bare "dark" is read as the background, and one tap corrects it. A slide takes
the version for its own panel; when only the other is stored it is blocked, and one is never made from the other.

Set up once: the kit at `private/deck/kit.pptx` (its SHA-256 is checked on every run), LibreOffice, and

```bash
python3 -m venv private/deck/venv && private/deck/venv/bin/pip install -r tools/deck/requirements.txt
private/deck/venv/bin/python tools/deck/test_deck.py   # the tool against the real kit; not part of npm test
```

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

## Bank details: a hard rule, checked in code

No bank detail (an IBAN that passes its checksum, or a labelled SWIFT, BIC, sort code, routing or account number) is
stored: the event schema refuses one in any field, the Telegram intake drops a note carrying one, and
`test/unit/no-bank-details.test.ts` fails if any file in the working tree (tracked, or untracked and not ignored) or
any blob anywhere in git history holds one. A hit already in pushed history that you decided not to rewrite is listed
in that test by blob id, with the decision (none today). The scan is a
text scan: it does not see lower case, other separators, a value split over lines or one built at run time from parts,
and the test says so.

## Design notes

- **Zod first.** Each entity has `XxxInputSchema`, `XxxSchema` (persisted) and `XxxPatchSchema`;
  types are `z.infer`. Object schemas are `.strict()`.
- **One conversion point.** `src/domain/common.ts` holds the codecs: Mongo stores `Date` and
  `ObjectId`; the domain/API boundary uses ISO strings and 24-char hex ids.
- **Repositories** validate on write and on read (schema drift throws `SchemaDriftError`), use
  keyset pagination on `_id` (`findMany(filter, { limit, sort, after })` → `{ items, nextCursor }`),
  and have **no delete methods** — state changes go through status fields. Filters passed to
  `findMany`/`count` use stored types (`toObjectId`, `Date`).
- **Optimistic locking.** Every document has a `version` (starts at 1, set by the repository).
  `updateById(id, patch, expectedVersion)` only applies if the stored version matches, increments
  it, and otherwise throws `VersionConflictError` (re-read and retry). It returns `null` when the
  id does not exist. Malformed ids return `null` from `findById`/`updateById`; a malformed
  `after` cursor throws `InvalidIdError`.
- **Read-modify-write:** `updateWithRetry(id, mutate, { attempts })` re-reads, applies
  `mutate(doc) => patch` and retries on `VersionConflictError`. Anything that holds a document
  across a pause (LangGraph nodes resumed after `interrupt()`, LLM calls) must use it instead of
  `updateById`. `mutate` must be side-effect free: it can run several times.
- **Schema drift** throws `SchemaDriftError` carrying `documentId`; a paging caller can resume past
  it with `after: err.documentId`.
- **Patches** are shallow: a provided array/object replaces the stored one. Clearing an optional
  field is not supported in M0.
- **Indexes** are ensured at startup (`src/mongo/indexes.ts`); startup fails fast if MongoDB is
  unreachable.

## License

[MIT](LICENSE)
