# M10: a Telegram relay on Cloudflare (scoped and built 17 Dec, cap added after review; not yet deployed)

**Why.** The Mac is off every weekend, from Friday evening to Monday, about 60 hours. Telegram keeps an undelivered
update for 24 hours. A note written on Saturday morning is gone before the Mac is back, and weekends are when MUG work
happens. That is a weekly loss, not a rare one.

**What.** A Cloudflare Worker receives Telegram's webhook. One Durable Object holds each update until the Mac takes
it, and pushes it to the Mac as it arrives. How long an update is kept is decided here, not by Telegram.

## Decisions (17 Dec)

1. **A Durable Object with WebSocket push, not D1.** The first scope rejected push as extra logic in Cloudflare. That
   was wrong: push is transport, not logic. The rule is no parsing, no model and no decisions, and forwarding a
   doorbell breaks none of it.
   - While the Mac is on, buttons stay instant.
   - While it is off, updates queue.
   - So the main cost of switching (slower buttons) disappears instead of being paid for.
   - While the socket is down or silent, a drain every 60 seconds stands in for it. While it is healthy, there is no
     polling, only a safety drain if none has run for 15 minutes.
2. **No bank-details exception, and none is needed.** The rule is about the record, not the transport. Messages
   already pass through Telegram's servers, and Cloudflare is a second transport. The guard that refuses to store a
   bank detail in the record is untouched. No exception is written into a rule to suit an implementation.
3. **Going back is one command:** `npm run telegram -- relay off`.
4. **Bounded, and a dropped note is always told** (after review): at most 2,000 held, the oldest evicted and counted,
   the count shown by `relay status` and told in Telegram while above zero (see "The cap").

## The Worker: dumb on purpose (`relay/src/worker.ts`)

| Route | Caller | What it does |
| --- | --- | --- |
| `POST /telegram` | Telegram | Checks the `X-Telegram-Bot-Api-Secret-Token` header against `TELEGRAM_WEBHOOK_SECRET`, else 401. Stores the raw body under its `update_id`; a retried delivery is stored once (`INSERT OR IGNORE`). Returns 200 only once the row is stored; a failed insert is a 5xx, so Telegram retries. Past the cap, evicts the oldest and counts them (see "The cap"). Then pushes `{"update_id": n}` to the Mac's socket, if one is open. Not JSON, or no integer `update_id`: 400. Over 256 KB: 413. |
| `POST /drain` | the Mac | `Authorization: Bearer <RELAY_DRAIN_TOKEN>`, else 401. Takes `{"ack_through": n, "told_evicted": k}`. Deletes every update with an id ≤ n (-1 deletes nothing), and takes k off the evictions not yet told. Returns the next 50 held, oldest first, with how many are held, when the newest arrived, the cap, and the eviction counters. |
| `GET /socket` | the Mac | The same bearer token, checked by the Worker before the request reaches the object. A WebSocket on the hibernation API: an idle open socket costs no duration. `"ping"` is answered `"pong"` by the runtime's auto-response, without waking the object. |

What the Worker does not do:
- It reads nothing but `update_id`, which it needs as the key.
- It calls no model.
- It makes no Telegram call, so it never holds the bot token.
- It writes no log lines, and request logs are off in `wrangler.toml`.
- The push is a doorbell, not a delivery: it carries the id only, and the bytes come by `/drain`.

### Rationale: the push is a doorbell, `/drain` the one door

The socket carries only an update's id. The bytes come by `/drain`, oldest first. The Mac
(`src/telegram/relay.ts`) handles updates only from a drain and acknowledges the prefix it handled with the next
drain.

The reason is the acknowledgement. `/drain` deletes every update with an id up to the one acknowledged, because that
is the only acknowledgement that stays correct across retries and lost responses. If the Mac handled a pushed update
directly while an older one was still held (a socket that reconnected, a drain in flight), acknowledging the newer id
would delete the older one unhandled. With one door, everything at or below the acknowledged id has been handled.

A push that arrives during a drain makes the drain run once more. Two drains never run at once.

Handling an update twice is safe. That happens only after a crash between handling an update and acknowledging it,
and the intake makes one proposal per update id.

### Storage: why a Durable Object is enough here

From Cloudflare's docs, read 17 Dec 2026:
- The Free plan can create only SQLite-backed Durable Objects.
- Limits: 100,000 requests a day, 13,000 GB-s of duration a day, 5 million rows read and 100,000 rows written a day,
  5 GB stored per account.
- Duration is billed only while the object is handling something; a hibernated socket costs nothing.

What the relay uses, in a day with the Mac on all day:
- Webhook deliveries: a few dozen.
- Wake drains: two per update.
- Safety drains: at most 96, one per 15 minutes without any drain.
- Fallback drains: one a minute, only while the socket is down. A socket that reconnects within seconds costs one or
  two.
- Pings: 2,880 socket messages, answered by Cloudflare's auto-response without waking the object. Cloudflare bills
  incoming WebSocket messages to a Durable Object at 20 to 1, so at most about 144 request-equivalents.
- Reconnects: one request each.

That totals a few hundred requests a day out of 100,000, which resets at 00:00 UTC, and none while the Mac is off.

**Why not poll every minute regardless** (the first build did, 1,440 a day): a healthy socket already delivers every
doorbell. Polling beside it bought nothing. The 15-minute safety drain remains for a doorbell lost in a way the
pings cannot see.

All of it is well inside the Free plan. **Cloudflare Queues are not used.** They are paid.

### The cap: at most 2,000 updates, the oldest evicted and counted

Without a bound, rows accumulate while the Mac is off. If the object's storage ever filled, `store()` would fail.
Telegram would retry for a while and then drop the update, so nothing would tell you. That is the silent loss the
relay exists to prevent, moved one level down. So the table is bounded:
- It keeps at most `MAX_HELD` = **2,000** updates.
- Past that, each new update evicts the oldest held.
- Every eviction is counted, so storage never fills and a delivery never fails for lack of room.

How N was chosen:
- **The limit to stay under.** Cloudflare's docs for the Free plan give 5 GB of storage per account. Per object, the
  limits table says 10 GB while the FAQ says 1 GB on Free. I took the smallest: **1 GB per object**.
- **The size of an update.** A text note is about 0.5–1 KB of JSON: the message, `from`, `chat`, and the date. A photo
  is about 1.5 KB, because it carries four sizes with their `file_id`s, not the image. A button press is about 1 KB.
  A very large update is a 4,096-character message, JSON-escaped, with entities, replying to another such message
  (`reply_to_message` embeds it). That stays in the tens of kilobytes. These figures are estimated from the Bot API's
  types; none was measured.
- **A per-update ceiling of 256 KB** (`MAX_BODY_BYTES`, counted in bytes). It sits well above any real update, so no
  real one is refused, and it makes the worst case computable.
- **The worst case:** 2,000 × 256 KB = **512 MB**. That is half the smallest per-object limit and a tenth of the
  account's, with room for SQLite's own overhead. Typical updates fill about 2 MB.
- **What it means in time.** A heavy weekend of MUG work is a few hundred updates, button presses included. So 2,000
  is several such weekends with the Mac off. Being evicted means the Mac stayed off for weeks.
- **Daily quotas.** An eviction is one delete per new update. The held count is kept in a counters row rather than
  counted, so no request scans the table. Row reads stay in single digits per request even when the relay is full,
  far from the 5 million rows read and 100,000 rows written a day.

What is counted, in the `counters` row:
- `evicted_total`: all evictions since the relay was created. Never reset.
- `evicted_untold`: evictions you have not been told about yet.
- `untold_from` and `untold_to`: when the evicted updates had arrived.

How you are told:
- Every drain returns the counters.
- When `untold` is above zero, the bot sends you, in Telegram (by `sendMessage`, which does not go through the relay):
  > NOTES LOST: the relay was full (it keeps 2000) and dropped the 2 oldest update(s) it held, received between
  > … and …. Anything you sent in that window may not have arrived: send those notes again.
- Only after that send succeeds does the next drain acknowledge them as told (`told_evicted`). A failed send is tried
  again at the next drain.
- `npm run telegram -- relay status` always shows the total, and the untold count with its window.

## The Mac's side

`npm run telegram` (and the launchd bot job) asks Telegram which way updates come: `getWebhookInfo` at start, and
every 60 seconds through the relay. It does not read a flag, which could disagree with Telegram. If it did disagree,
Telegram would answer 409, `getUpdates` would be unusable, and the bot would sit silent.

- **No webhook:** long polling, as before.
  - Telegram refusing a poll with 409 means a webhook was set (by `relay on`), and the bot switches by itself.
  - If the relay is configured, the bot first drains anything the relay still holds, then retries every 15 minutes
    until that drain succeeds.
- **A webhook to this relay:** the receiver starts.
  - The socket is opened. A push wakes a drain at once.
  - Pings go out every 30 s. With no pong for 75 s, the socket is reconnected with backoff from 5 s to 60 s.
  - While the socket is not healthy (closed, or no pong for 75 s), a drain runs every 60 s.
  - While it is healthy, a safety drain runs only if no drain at all has run for 15 minutes.
  - When the webhook is removed (`relay off`), there is one last drain, then long polling.
- **A webhook to anything else:** the bot stops and says so.

Both ways go through `TelegramBot.receive`: handle the update, then move the Mongo cursor past it, never backwards.
Update ids are one sequence across both, so long polling resumes from the same cursor. Through the relay, the 24-hour
warning at start is not given, because a gap loses nothing.

## Constraints, stated plainly

**1. This is a switch, not an addition.** While a webhook is set, `getUpdates` does not work. Long polling stops, and
the Worker becomes a dependency with **no fallback**.

**2. If the Worker is unreachable** (Cloudflare down, an error, or the Free plan's daily limit exhausted, which
Cloudflare answers with Error 1027):
- Telegram retries and "gives up after a reasonable number of attempts". Meanwhile the update waits at Telegram, under
  the same 24 hours as today.
- So the relay removes the loss when the **Mac** is off, not when the **Worker** is down.
- The bot sees it in `getWebhookInfo` (a new `last_error_date`, or `pending_update_count` above 0 on two checks in a
  row) and tells you once a day. The message goes by `sendMessage`, which does not depend on the Worker.

**3. Going back:** `npm run telegram -- relay off`, one command:
1. `deleteWebhook` without `drop_pending_updates`. Anything Telegram holds stays for long polling.
2. The launchd bot job is stopped, so two processes do not drain at once.
3. The relay is drained to empty, each update handled. These updates were already delivered to the Worker with a 200,
   so Telegram no longer has them, and skipping this step would lose them.
4. The launchd bot job is started again, and it long-polls from the same cursor.

If step 3 cannot reach the relay, long polling is still restored. What the relay holds waits for
`npm run telegram -- relay drain`, and the bot also tries at each start and every 15 minutes.

If you run the bot by hand instead of under launchd, it notices the removed webhook within a minute and drains by
itself. A batch handled by both processes is safe (one proposal per update id).

**4. A 401 still costs a request.** Telegram's secret and the Mac's token protect the data: nothing is stored or
returned without them. They do not protect the quota. Every request to the Worker counts against the Free plan's
100,000 a day, whether it is answered 200 or 401. Someone who finds the `workers.dev` address can exhaust the day's
quota with requests that store nothing. Telegram's deliveries would then fail until 00:00 UTC, Telegram would hold
the updates and retry, and the bot would tell you through `getWebhookInfo` (constraint 2). This is a known limit, not
a defect. The address is unlisted and the quota resets daily. Cloudflare's rate limiting in front of the Worker is
the remedy if it ever happens.

**5. Message content now rests on your Cloudflare account** as well as on Telegram's: the text of every note, captions,
your chat id, and button presses. Photos and files stay on Telegram, because an update carries only a `file_id`.

How long it rests:
- With the Mac on, a row lives for well under a second.
- With the Mac off, for as long as the Mac is off. That is the point of the relay.

Deleting a row on acknowledgement is not erasing it: Durable Object storage keeps point-in-time recovery. I did not
confirm that window for SQLite-backed objects; Cloudflare documents 7 days for D1 on Free.

None of this touches the record. The bank-details guard (`no-bank-details.test.ts`, the schema refusal, the intake
dropping such a note) is unchanged.

## Secrets: where each one lives

| | Cloudflare (`wrangler secret put`) | `.env` on the Mac | Why |
| --- | --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | **no** | yes | The Worker never calls Telegram. A leak from Cloudflare cannot post as the bot. |
| `TELEGRAM_WEBHOOK_SECRET` | yes | yes | The Worker checks it on each delivery; `relay on` gives it to `setWebhook`. 32 to 256 characters of `A-Za-z0-9_-`. |
| `RELAY_DRAIN_TOKEN` | yes | yes | The Mac's bearer token on `/drain` and `/socket`. Compared in constant time: both sides hashed, then compared in full. Separate from the webhook secret, so knowing one gives neither draining nor planting. |
| `TELEGRAM_RELAY_URL` | n/a | yes | The `workers.dev` address. Not a secret. |
| Cloudflare login | n/a | **no** | `wrangler login` keeps it in wrangler's own config in your home directory. |

`relay/wrangler.toml` holds no secret and is committed.

The token goes in the WebSocket's `Authorization` header (Node's WebSocket takes headers), never in a URL.

Considered and not chosen: Cloudflare Access with a service token. It is stronger at the edge, but it is a Zero Trust
application to keep, for one caller.

## Deployment

**Once, by hand:**

```bash
cd relay
npm install                     # wrangler
npx wrangler login              # approve in the browser
openssl rand -hex 32            # -> TELEGRAM_WEBHOOK_SECRET (in .env too)
openssl rand -hex 32            # -> RELAY_DRAIN_TOKEN (in .env too)
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put RELAY_DRAIN_TOKEN
npx wrangler deploy             # first time: choose the account's workers.dev subdomain
```

Put the printed URL in `.env` as `TELEGRAM_RELAY_URL`. Then:

```bash
npm run telegram -- relay status   # "The relay answers. It holds 0 update(s)."
npm run telegram -- relay on       # refuses to switch if the relay does not answer with your token
```

Send `/events` to the bot: the answer arriving is the end-to-end proof. Wrangler may ask you to accept terms or create
the `workers.dev` subdomain on the first deploy.

**After that:** `cd relay && npx wrangler deploy` after any change to the Worker. Deploying does not change the
webhook.

**How you know it is receiving:**
- `npm run telegram -- relay status` shows:
  - which way updates come;
  - what Telegram reports: how many are waiting, and the last delivery error;
  - whether the relay answers, how many updates it holds of at most 2,000, and when the newest arrived;
  - what the cap has evicted: `none`, or the total and how many have not yet been told. Counts only.
- The bot's log (`private/daily/telegram.log` under launchd) shows `relay: socket open` and
  `relay: handled n update(s)`.
- Telegram failing to deliver to the relay is told to you in Telegram, once a day. Notes the cap dropped are told at
  the first drain after it happened.
- By hand: `npm run tail` in `relay/` (`wrangler tail`), and the dashboard's request metrics for the Worker.

## Tests

`test/unit/relay.test.ts` runs the Worker and its Durable Object in Node, with `node:sqlite` standing in for the
object's SQLite. It covers:
- the secret, the token, raw bytes and retries stored once, 400/413 (in bytes)/404;
- the cap: the newest 2,000 kept, the oldest evicted and counted with their window, the kept held count exact across
  acks and retries, told evictions leaving the untold count, the Mac telling in Telegram and retrying a failed send;
- oldest first, acknowledgement, the batch limit, a push carrying the id only;
- the Mac draining the real Worker across batches;
- a failed update kept for the next drain, and a body that is not JSON acknowledged without blocking the rest;
- pushes coalescing into one more drain; a healthy socket polling only every 15 minutes; a silent socket closed after
  75 s, polled every 60 s while down, and reconnected;
- the health notice;
- the exact `setWebhook` and `deleteWebhook` payloads.

Not tested here: the WebSocket upgrade itself and hibernation, which exist only in Cloudflare's runtime. The first
`relay status` after deploy and a `/events` round trip are that test.

## Not in scope

- Any parsing, filtering or answering in the Worker.
- Cloudflare Queues.
- A custom domain.
- Moving the page (M7) or the daily run off the Mac.

Sources (read 17 Dec 2026):
- Cloudflare: [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/),
  [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/),
  [D1 limits](https://developers.cloudflare.com/d1/platform/limits/),
  [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/),
  [Workers limits](https://developers.cloudflare.com/workers/platform/limits/).
- Telegram: the [Bot API](https://core.telegram.org/bots/api).
