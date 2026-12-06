---
"mipi": minor
---

MIPI-120: `schedule`, `message_bot` and `forget` ask the owner first in a turn that read outside content, as `remember` already did. A web page can no longer schedule itself to run again later, hand its instructions to another bot, or quietly delete a saved lesson.

**Added**

- `untrustedGate` in core (`src/agent/untrusted-gate.ts`): a tool whose effect outlives the turn asks the owner for that exact call when the run called an untrusted tool (`web_fetch`, `secret_get`). It reads the run in its own commit, so it holds across a restart; an approved call runs without checking again.

**Changed**

- `schedule` asks after untrusted content, showing the instruction and its timing. A recurring successor (`sourceScheduleId`) copies its stored instruction and doesn't ask.
- `message_bot` asks after untrusted content, showing the bot and the text. A replay of a message already sent doesn't ask again.
- `forget` asks after untrusted content, showing the lesson's text, and is refused in a relay or bot turn, as `remember` is.
- A call's own text on an approval card is cut to 240 characters, and every approval summary to 600, so a long instruction can't flood the card or the Telegram notice. The full arguments stay under Arguments.
- `schedule` in a reminder's own run is refused before it asks, since approving it would only fail. A bad time or a missing delivery is also refused before asking. After you approve, the time is checked again, so a time that passed while the card waited fails clearly instead of scheduling into the past.
- `message_bot` to a bot that doesn't exist, or to itself, is refused before asking. `forget` of a lesson that doesn't exist says so without asking.
- Clean owner turns are unchanged. Relay and bot turns still reach `schedule` and `message_bot` as before; carrying a bot's untrusted reads across a hop is part of MIPI-119.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- One new optional per-task document, `app.approval-summary`, holding a card's summary while a call waits. An older build ignores it. Rolling back works.
