---
"mipi": minor
---

MIPI-246, second part: a reminder tells you what another bot changed for it.

**Changed**

- **When a reminder hands work to another bot, you are told what that bot changed**, once. The web chat shows it under MiPi's message, as for the reminder's own changes. In Telegram you get a line when a change may not have gone through, or when MiPi has nothing else to say.
- **If the other bot's answer never comes back**, because it had nothing to say, failed, ran out of rounds or was stopped, you are told at once: "cloudy made 1 change in Cloudflare."

**Fixed**

- What another bot finds for a reminder you set in Telegram now reaches that Telegram chat. Before, it stayed in the web chat.

**Pi Durable**

- None. No ledger changes.

**Migration**

- Nothing to do. An older build ignores the new optional data, and then doesn't tell those changes. Not one-way.
