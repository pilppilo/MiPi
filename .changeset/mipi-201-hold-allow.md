---
"mipi": minor
---

MIPI-201: a plug tool set to Allow no longer runs by itself on another bot's or the relay's turn once the chat has read outside content.

**Changed**

- On a turn started by the relay or another bot, or one that reads another bot's answer, a change by a plug tool set to **Allow** shows the plug card while the chat can still see outside content, such as a web page, a search or a plug's answer. Before, it ran if the chat held no private data. Your own turns and reminders are as before.
- `plug_list` marks such a tool as asking on those turns.

**Fixed**

- A web page read by one bot could make changes through another bot's allowed plug.

**Pi Durable**

- No version or ledger change.

**Migration**

- None. Not one-way.
