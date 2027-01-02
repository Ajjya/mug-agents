# Design

## Where a change is documented

> A change documents itself in its area file. The README changes only when what the
> project _is_ changes — not when something is added to it.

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
- **Patches** are shallow: a provided array/object replaces the stored one, and `undefined` means "not
  provided". Taking an optional field off is said explicitly: `withUnset(patch, ['venueOrganisationId'])`.
- **Indexes** are ensured at startup (`src/mongo/indexes.ts`); startup fails fast if MongoDB is
  unreachable.

## For the next cleanup

Code known to have no caller, and left where it is on purpose: it was outside what was agreed for the change that
orphaned it. Take an entry off when it is removed or used again.

| What                                                                                                           | Where                                     | Since                                            |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------ |
| `findBySpeakerAndStatus`, with its in-memory twin, its contract test and its index `messages_speakerId_status` | `src/repositories/messages.repository.ts` | 2027-01-01, the speaker chase pipeline taken out |
| `isSpeakerReview`                                                                                              | `src/approvals/approval.schema.ts`        | the same                                         |
| `MessageFacts` (the type; its schema is used)                                                                  | `src/domain/message.schema.ts`            | the same                                         |
| `SpeakerPipelineStore.currentStatus`: only tests call it                                                       | `src/agents/speakers/speakers.store.ts`   | the same                                         |
