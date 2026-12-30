---
"mipi": minor
---

MIPI-246, first part: work you ask for follows the same rules, whichever bot does it.

**Changed**

- **Asking MiPi to ask another bot is now the same as asking that bot yourself.** An allowed plug tool runs with no card, also for follow-ups, answers and what your reminders hand on. Before, it was refused in a chat that held private data. The Vault, the browser, your computers, memory and reminders follow the same rule.
- **Handing work to a bot or a cobot never asks.** If the turn read outside content, the work takes that mark along, and the other bot then acts as if it had read the content itself: an allowed tool still runs, and saving a memory or setting a reminder asks you.
- **A bot you ask through MiPi can set reminders for you.** They arrive where you asked: your Telegram chat, or that bot's chat on the web.
- **The relay can no longer set reminders or hand work to a bot.** Both were possible in a chat with no private data. They are refused now, never asked about, also when the relay's message shares a turn with yours.
- What asks you when you talk to a bot directly still asks: a tool on Ask first, a sign-in on Ask every time, commands and file changes on your PC, and Vault and sign-in cards.

**Pi Durable**

- None. No ledger changes.

**Migration**

- Nothing to do. MiPi stores who started each piece of bot work, which an older build ignores. Not one-way.
- Bot work that was already waiting when you update has no such record, so it keeps the old rules.
- A card for handing on work that was open when you update still takes your answer.
