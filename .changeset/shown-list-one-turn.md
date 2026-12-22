---
"mipi": patch
---

MIPI-182: A new vague "stop" asks again after the owner said to keep the work going.

**Changed**

- `stop_cobot_run` and `stop_bot_run`: the list a refusal gives counts as shown for the turn that got it and the next one, not for an hour. After any later message, a stop of one of several, or of all, is refused with a fresh list first.
- Unchanged: the owner's answer in the next message works on the first call, and "stop everything" or a named stop still works within one turn.
- If a bot's reply or a reminder comes in between, the owner's answer can cost one more refused call in the same turn.

**Fixed**

- On staging, "stop" was asked about, the owner said "never mind, keep them all going", and the next "stop" cancelled all five assignments without asking.

**Pi Durable**

- No version change (1.10.0) and no ledger change.

**Migration**

- No stored data changes. Not one-way.
