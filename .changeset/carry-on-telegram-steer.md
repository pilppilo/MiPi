---
"mipi": patch
---

MIPI-157 PR 5a-1: Carrying on after a side question, Telegram messages that reach a running task, and honest results for stopped tools.

**Added**

- Every bot with tools now has a short static playbook for messages that arrive while it works: end a task when you want it stopped, however you say it, and leave other work alone; switch when corrected; and otherwise answer briefly beside the next step and carry on. It also opens longer work with a line and gives short updates.
- A tool that was stopped while it ran, and isn't safe to run again, now says that it may have happened anyway. When a bot stops or redirects a cobot or another bot, it is told which tools that applies to.

**Changed**

- A Telegram message sent while MiPi works is read after the current step instead of after the whole task. While MiPi is writing its answer, the message still waits for that answer.
- Telegram still gets one reply when the task ends. What MiPi said after a message that arrived midway, such as the answer to a side question, now comes with that reply, unless the final answer repeats it line for line. Before, only the final answer was delivered.

**Pi Durable**

- No version change (1.10.0). Ledger: L26 added, a stopped tool call says its outcome is unknown, with the two cases it can't see.

**Migration**

- New optional fields: `first` on the runs in `app.proactive`, `abortedAfter` and `uncertain` in `app.worker-control`, `uncertain` on a bot tool's receipt. Older builds ignore them. Not one-way. The system prompt changes once, so each chat's first turn after the update misses the prompt cache.
