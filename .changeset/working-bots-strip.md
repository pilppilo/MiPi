---
"mipi": minor
---

MIPI-157 PR 4: See which bots are working for a chat, and stop them there.

**Added**

- A strip above the message box shows each bot that is working on something for the open chat: its name, the task, and what it is doing now (the tool, Thinking, Waiting for approval, or Queued). **Open** goes to that bot's chat. **Stop** ends everything the chat gave it, and the bot stays available. If the task was only waiting while the bot did something else, only the task goes.
- When you stop a bot's work for MiPi or another bot, the one that handed it out is told: which tasks stopped, which go on, and any tool that may have gone through anyway. It no longer waits for an answer that won't come.

**Changed**

- Stop in a bot's own chat, or in the Workbench, tells the bot's model that the task it was on for another bot is cancelled, so it doesn't take it up again. Tasks waiting behind it still run next, as before.
- "Stopping…" shows the same in the message box, the Workbench and the strip, also when Stop was pressed in another tab (MIPI-178).

**Pi Durable**

- No version change (1.11.0). Ledger: L18 and L19 now also describe the owner's Stop on a bot that works for another. No new entry.

**Migration**

- New optional fields on `app.run-control` and `app.worker-control`, which an older build ignores. The web app shows the strip only with an agent that advertises `workers`. Not one-way.
