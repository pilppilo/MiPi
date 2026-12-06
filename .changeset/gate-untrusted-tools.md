---
"mipi": minor
---

MIPI-120: `schedule`, `message_bot` and `forget` ask the owner first in a turn that read outside content, as `remember` already did. A web page can no longer schedule itself to run again later, hand its instructions to another bot, or quietly delete a saved lesson.

**Added**

- `untrustedGate` in core (`src/agent/untrusted-gate.ts`): a tool whose effect outlives the turn asks the owner for that exact call when the run called an untrusted tool (`web_fetch`, `secret_get`). It reads the run in its own commit, so it holds across a restart; an approved call runs without checking again.

**Changed**

- `schedule` asks after untrusted content, showing the instruction and its timing. A recurring successor (`sourceScheduleId`) copies its stored instruction and doesn't ask.
- `message_bot` asks after untrusted content, showing the bot and the text. A replay of a message already sent doesn't ask again.
- `forget` asks after untrusted content, showing the lesson's id, and is refused in a relay or bot turn, as `remember` is.
- Clean owner turns are unchanged. Relay and bot turns still reach `schedule` and `message_bot` as before; carrying a bot's untrusted reads across a hop is part of MIPI-119.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None: no stored data changes. Rolling back works.
