# The Telegram relay

A small Cloudflare Worker that holds your Telegram messages while the Mac is off, and hands them over when it comes
back.

## Why it exists

Telegram keeps a message for the bot for **24 hours**. If nobody collects it in that time, Telegram deletes it.

The Mac is off from Friday evening to Monday morning, about 60 hours. A note written on Saturday morning used to be
gone before the Mac woke up, and weekends are when most MUG work happens.

The relay closes that gap. Telegram hands every message to the relay straight away, and the relay keeps it until the
Mac takes it, however long that is.

## The pieces

```mermaid
flowchart LR
    phone["📱 You, in Telegram"]
    tg["Telegram's servers"]
    subgraph cf["Cloudflare (free plan)"]
        worker["Worker<br/>checks the secret"]
        do[("Durable Object<br/>SQLite: held messages")]
    end
    subgraph mac["Your Mac"]
        bot["The bot<br/>npm run telegram"]
        app[("MongoDB<br/>the record")]
    end

    phone --> tg
    tg -- "webhook: each message, at once" --> worker
    worker --> do
    do -. "socket: 'something arrived'" .-> bot
    bot -- "drain: give me what you hold" --> worker
    bot --> app
    bot -- "replies, buttons<br/>(straight to Telegram)" --> tg
```

- **Telegram** sends each message to the relay's address the moment you write it. This is called a webhook.
- **The Worker** is the relay's front door. It checks that the message really comes from Telegram, using a shared
  secret, and passes it on.
- **The Durable Object** is a small database that holds the messages.
- **The bot on your Mac** takes the messages from the relay, reads them, and answers you. Its replies go straight to
  Telegram, not through the relay.

## The relay is deliberately dumb

The relay does not read your notes, call a model or make a decision. It never has the bot's token, so it cannot write
to you or post as the bot. Its whole job:

1. check the secret,
2. store the message exactly as it came,
3. ring the Mac's doorbell,
4. delete what the Mac says it has finished with.

All the thinking stays in one place: the app on your Mac.

## A message, step by step

### When the Mac is on

```mermaid
sequenceDiagram
    autonumber
    actor You
    participant TG as Telegram
    participant W as Relay (Worker + DO)
    participant Bot as Bot on the Mac

    Note over Bot,W: The bot keeps a socket open to the relay
    You->>TG: "NORVELA fits 60 people"
    TG->>W: webhook POST /telegram (with the secret)
    W->>W: check the secret, store the message
    W-->>TG: 200 OK (only after it is stored)
    W-)Bot: doorbell: {"update_id": 812}
    Bot->>W: POST /drain (with the Mac's token)
    W-->>Bot: the held messages, oldest first
    Bot->>Bot: read the note, make the proposal
    Bot->>TG: reply with the buttons
    TG->>You: the proposal
    Bot->>W: next drain: "done up to 812"
    W->>W: delete 812
```

All of this takes well under a second, so buttons feel instant.

### When the Mac is off (the weekend)

```mermaid
sequenceDiagram
    autonumber
    actor You
    participant TG as Telegram
    participant W as Relay
    participant Bot as Bot on the Mac

    Note over Bot: Friday evening: the Mac is off
    You->>TG: Saturday 10:12, a note
    TG->>W: webhook
    W->>W: stored (nobody to ring)
    You->>TG: Sunday 18:40, another note
    TG->>W: webhook
    W->>W: stored
    Note over Bot: Monday 08:30: the Mac wakes, the bot starts
    Bot->>W: drain
    W-->>Bot: Saturday's note, then Sunday's
    Bot->>TG: replies to both
    Bot->>W: drain: "done up to Sunday's"
    W->>W: deleted
```

Nothing is lost. Telegram's 24 hours do not matter any more, because Telegram delivered the messages to the relay
straight away.

## Why the doorbell carries no message

When something arrives, the relay sends the Mac only its number, never its content. The Mac then always collects
messages through one door, `/drain`, oldest first.

The reason is how the Mac says it is finished. It says "done up to number 812", and the relay deletes everything up
to 812. Suppose the Mac handled a pushed message 812 directly while an older message 811 was still waiting, for
example because the socket had just reconnected. "Done up to 812" would then delete 811 unread. With one door, oldest
first, everything up to the number the Mac names has really been handled.

## Three ways a message reaches the Mac

```mermaid
flowchart TD
    arrive["A message is stored in the relay"]
    arrive --> q1{"Is the socket<br/>open?"}
    q1 -- yes --> push["Doorbell → drain at once<br/>(well under a second)"]
    q1 -- no --> q2{"Is the Mac on?"}
    q2 -- yes --> poll["The bot drains every 60 s<br/>while the socket is down<br/>(and reconnects it)"]
    q2 -- no --> wait["Held until the bot starts,<br/>then drained first thing"]
```

- **The socket** is the normal path.
- **A drain every 60 seconds, only while the socket is down.** The bot pings the socket every 30 seconds. If no
  answer comes back for 75 seconds, it counts the socket as dead, polls every minute, and reconnects. Once the socket
  is back, polling stops.
- **A safety drain every 15 minutes**, even with a healthy socket, should a doorbell ever be lost.
- **The drain at start** collects everything that arrived while the Mac was off.

This keeps requests low. With the Mac on all day and a healthy socket, the relay uses a few hundred of the 100,000
free requests a day (two per message, at most 96 safety drains, the pings). With the Mac off, it uses none. The quota
resets every day at 00:00 UTC.

## The cap: a full relay is never silent

While the Mac is off, messages pile up. The relay keeps at most **2,000**. When a new message arrives beyond that,
the oldest one is dropped and counted. That way the relay never runs out of room, which would otherwise make it
refuse messages in silence.

```mermaid
flowchart LR
    new["New message"] --> store["Stored"]
    store --> full{"More than<br/>2,000 held?"}
    full -- no --> ok["Done"]
    full -- yes --> evict["Drop the oldest,<br/>count it, note when it arrived"]
    evict --> tell["Next drain: the bot tells you in Telegram<br/>NOTES LOST … send those notes again"]
```

2,000 is many weekends of heavy use. Reaching it means the Mac was off for weeks. If it ever happens, you are told
plainly which time window was lost, and `relay status` keeps the count. The reasoning behind the number is in
`specs/M10-telegram-relay.md`.

## When something goes wrong

| What happens | What it means | How you find out |
| --- | --- | --- |
| The Mac is off | Messages wait in the relay. Nothing is lost. | Nothing to find out: they arrive when it starts. |
| The socket drops | Within 75 seconds the bot notices, polls every 60 seconds and reconnects. | `relay: socket closed` in the bot's log. |
| The relay (Cloudflare) is down | Telegram retries, but keeps messages only **24 hours**, as before. | The bot checks with Telegram every minute and tells you in Telegram, once a day. |
| The relay was full | The oldest messages were dropped. | A "NOTES LOST" message in Telegram, and `relay status`. |
| The free daily quota ran out | Same as "down" until 00:00 UTC. | Same as "down". |

## Switching on and off

Telegram allows **either** a webhook (the relay) **or** long polling (the old way), never both. So the relay is a
switch.

```mermaid
stateDiagram-v2
    direction LR
    Polling: Long polling<br/>(the old way, 24 h limit)
    Relay: Through the relay<br/>(no limit while the Mac is off)
    Polling --> Relay: npm run telegram -- relay on
    Relay --> Polling: npm run telegram -- relay off
```

The bot does not rely on a setting to know which mode it is in. It asks Telegram, at start and every minute, so it
always follows the real state.

**`relay on`** first checks that the relay answers with your token, and refuses to switch if it does not. Then it
points Telegram's webhook at the relay. A running bot notices within a minute and switches by itself.

**`relay off`** goes back in one command:

```mermaid
sequenceDiagram
    autonumber
    participant You as You (terminal)
    participant TG as Telegram
    participant W as Relay
    participant Bot as Bot (launchd)

    You->>TG: deleteWebhook (keep what is pending)
    Note over TG: new messages now wait for long polling
    You->>Bot: stop
    You->>W: drain until empty, handle each message
    You->>Bot: start again
    Bot->>TG: long polling, from the same place
```

The final drain matters. Messages in the relay have already been delivered as far as Telegram is concerned, so only
the relay still has them. If the relay cannot be reached at that moment, long polling still comes back. The bot then
tries to collect the leftovers at every start and every 15 minutes, and you can also run
`npm run telegram -- relay drain` yourself.

## Secrets: what lives where

```mermaid
flowchart LR
    subgraph env[".env on the Mac"]
        t["TELEGRAM_BOT_TOKEN"]
        s1["TELEGRAM_WEBHOOK_SECRET"]
        s2["RELAY_DRAIN_TOKEN"]
        u["TELEGRAM_RELAY_URL"]
    end
    subgraph cfs["Cloudflare (wrangler secret put)"]
        c1["TELEGRAM_WEBHOOK_SECRET"]
        c2["RELAY_DRAIN_TOKEN"]
    end
    s1 === c1
    s2 === c2
```

- **The bot token** stays only on the Mac. Cloudflare never sees it.
- **The webhook secret** is what Telegram shows the relay, so the relay knows a message is real.
- **The drain token** is what the Mac shows the relay, so nobody else can read or empty it.
- The two secrets are different random strings (`openssl rand -hex 32`), so knowing one does not give the other.

**Where your notes are stored.** With the relay on, your messages are stored on your Cloudflare account as well as on
Telegram's servers. With the Mac on, each one stays there for under a second. With the Mac off, it stays until the
Mac is back. The record itself, in MongoDB on your Mac, is unchanged.

## Everyday commands

Run these from the project root, not from `relay/`.

```bash
npm run telegram -- relay status   # mode, Telegram's view, what the relay holds, anything dropped
npm run telegram -- relay on       # switch to the relay
npm run telegram -- relay off      # back to long polling, in one command
npm run telegram -- relay drain    # collect leftovers after an off that could not reach the relay
```

These run inside `relay/`:

```bash
npx wrangler deploy                # after changing src/worker.ts
npm run tail                       # watch requests live (no message content)
```

## Files

| File | What it is |
| --- | --- |
| `relay/src/worker.ts` | The Worker and the Durable Object: the whole relay. |
| `relay/wrangler.toml` | Its Cloudflare configuration. It contains no secret. |
| `src/telegram/relay.ts` | The Mac's side: draining, the socket, the health check. |
| `scripts/telegram.ts` | The bot, and the `relay on/off/status/drain` commands. |
| `test/unit/relay.test.ts` | Tests: the Worker runs in Node with a local SQLite. |
| `specs/M10-telegram-relay.md` | The full design: decisions, limits, how the numbers were chosen. |
