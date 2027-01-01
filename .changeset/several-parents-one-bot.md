---
"mipi": patch
---

MIPI-177: A bot that works for several others at once keeps their work apart, and a Stop is finished for all of them. Nothing changes yet for work MiPi hands out: today each bot gets work from one other bot only. It has to be right before bots can message each other (MIPI-195).

**Fixed**

- A bot can only correct work it handed over itself, never another bot's on the same worker.
- When you stop a bot that works for two others, what waits behind it starts only once the Stop is finished for both, also after a restart. Before, the second one could be told about a tool of the next work.
- When you stop that bot from one of their chats, the other one is told too, and a correction it had waiting is taken out.
- When one bot stops or replaces its work and that ends a run shared with another's, the other one is told that its work ended and why. Its work isn't started again, since part of it may be done already, and a correction of it that was still waiting is taken out. The bot itself is told that all of it is off, so it doesn't answer any of it later.

**Pi Durable**

- L19 now covers the note to each other parent, in a commit of its own.

**Migration**

- None. A build from before this one can still be rolled back to.
