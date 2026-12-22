---
"mipi": patch
---

MIPI-183: "Stop" can no longer archive a bot, and archiving from chat never cancels work.

**Changed**

- `stop_bot` is now `archive_bot`, and comes after the tools that stop work in MiPi's tool list. The web shows both names as "Archive bots", so older chats still read right.
- `archive_bot` and `archive_cobot` only put away what is idle. While the bot, or one of the cobots that would go with it, is running, waiting for an approval, has work queued, is being stopped or redirected, or has a reply on its way to it, they change nothing and say which and why. Future reminders don't count: they are held until a restore, as before.
- Unchanged: **Archive** in the web app still asks first, and still stops the work.

**Fixed**

- "Stop <bot>" in MiPi's chat could call `stop_bot`, which archived the bot and its cobots and cancelled everyone's work there. In a chat that had read nothing from outside, nothing asked first.

**Pi Durable**

- No version change (1.10.0) and no ledger change.

**Migration**

- MiPi's chat gets the renamed tool on the next start, which costs one prompt cache miss. No stored data changes. Not one-way.
