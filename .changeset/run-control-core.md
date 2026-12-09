---
"mipi": minor
---

MIPI-71: stop and steer a run, in the agent and the web session core. The buttons come with MIPI-129.

**Added**

- `conversation.stop` ends a conversation's run. Queued web messages come back to the app; messages from Telegram, the relay, reminders and other bots stay queued and run next. A retry after a reconnect returns the same messages and stops nothing again, and a restart finishes a Stop it cut short.
- `queued.steer` sends a queued web message now, and `prompt.submit` takes `mode: "steer"`: the message joins the run after its current tool round.
- The `run.control` capability, so the app never sends these to an older agent.

**Changed**

- Archiving a bot withdraws its queued messages in the same step that archives it.

**Pi Durable**

- Ledger: L18 added (queued inputs are withdrawn inside MiPi's own commit) and L19 added (an empty write starts the queue after a Stop).

**Migration**

- None. Messages already queued from other doors when this is deployed are still withdrawn by a Stop, as by an abort before.
