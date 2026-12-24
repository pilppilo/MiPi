---
"mipi": minor
---

MIPI-157: When your message interrupts an answer, MiPi goes on from where it stopped instead of writing it all again.

**Changed**

- A message that cuts an answer short now tells the model so, in every chat, also one without tools: deal with the message, then go on from the same point without repeating what is on screen, unless the message changes or ends the answer. The playbook line that told it to write the whole answer again is gone.
- An answer that leaves the chat (to another bot, Telegram or the relay) is no longer cut once its text has begun. It is finished, and your message is read right after it. While the model is still thinking, or between its steps, a message is read at once as before.

**Fixed**

- An interrupted answer could appear twice in the chat, or reach another bot with its first part missing.

**Pi Durable**

- No version change (1.11.0). Ledger: L27 says which answers are cut, and what the model is told.

**Migration**

- Nothing new is stored. The system prompt changes once, so each chat's first turn after the update misses the prompt cache.
