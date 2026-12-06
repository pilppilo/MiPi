---
"mipi": minor
---

MIPI-120: `schedule`, `message_bot` and `forget` ask the owner first while outside content is in the chat's context, as `remember` now does too. A web page can no longer schedule itself to run again later, hand its instructions to another bot, or quietly delete a saved lesson.

**Added**

- `untrustedGate` in core (`src/agent/untrusted-gate.ts`): a tool whose effect outlives the turn asks the owner for that exact call while an untrusted tool's call or result (`web_fetch`, `secret_get`) is still in the conversation's context. It reads that in its own commit, so it holds across a restart; an approved call runs without checking again.
- `contextTouched` (`src/agent/untrusted.ts`): taint lasts for the conversation, not just the run. A page read in one run still steers the model on the owner's next message, so that message is no reason to trust the call. Compaction doesn't clear it, since the summary is written from the page too; a plain reset (a new context) does. The scan is incremental, kept per conversation in `app.untrusted-mark`, so a long chat is read in full only once. A fork starts with no mark and reads its own visible history once, so a fork taken before the parent's reset keeps the page's taint, and a fork taken before the page doesn't inherit it.
- A gated call whose arguments are too long for the card to show in full (2,000 characters) is refused instead of asked, so the owner never approves text they couldn't see.

**Changed**

- `remember`, and the bot tools that need an owner-only turn (`bind_door` and the like), use the same conversation-wide taint: after a page, they ask (or refuse) until the chat is reset. The vault's own facts (`first-use`, `auto`) still look at the run; moving them is tracked in MIPI-122.

- `schedule` asks after untrusted content, showing the instruction and its timing. A recurring successor (`sourceScheduleId`) copies its stored instruction and doesn't ask.
- `message_bot` asks after untrusted content, showing the bot and the text. A replay of a message already sent doesn't ask again.
- `forget` asks after untrusted content, showing the lesson's text, and is refused in a relay or bot turn, as `remember` is.
- A call's own text on an approval card is cut to 240 characters, and every approval summary to 600, so a long instruction can't flood the card or the Telegram notice. The full arguments stay under Arguments.
- `remember` refuses an empty or oversized lesson before it asks, so a card never shows a lesson cut short that would fail on approval.
- `schedule` in a reminder's own run is refused before it asks, since approving it would only fail. A bad time or a missing delivery is also refused before asking. After you approve, it keeps the time the card showed: "in 600 seconds" or "tomorrow at 9" counts from when it asked, not from your answer. A time that passed while the card waited fails clearly instead of scheduling into the past.
- `message_bot` to a bot that doesn't exist, or to itself, is refused before asking. `forget` of a lesson that doesn't exist says so without asking, but a relay or bot turn gets only the refusal, so it can't probe which lessons exist.
- `search_history` counts as untrusted. Its answer is written from other conversations, which may hold a page or a relay message, so it could otherwise carry page text into a clean chat with no card.
- The tool descriptions and `remember`'s card say the gate lasts while outside content (a page, a secret's response, a history search) is still in the chat's context, until a reset, not just "in this turn".
- The taint scan keeps one query across its pages, and writes its mark only when it moved.
- `remember`'s card shows the lesson as it will be kept, with padding and invisible characters dropped. A call whose arguments are too long to show in full on the card is refused instead of asked, as the other gated tools do, so padding can't push the end of a lesson off the card.
- `schedule`'s card names the clock time it pinned ("(in 10 minutes), first Sun 14:10").
- `message_bot` looks its target up once on a clean call.
- Clean owner turns are unchanged. Relay and bot turns still reach `schedule` and `message_bot` as before; carrying a bot's untrusted reads across a hop is part of MIPI-119.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- `app.schedule-intent` gains an optional `timing`, the time a waiting `schedule` card showed. Two new optional documents: `app.approval-summary` per task, holding a card's summary while a call waits, and `app.untrusted-mark` per conversation, holding how far the taint scan has read. An older build ignores both. Rolling back works.
