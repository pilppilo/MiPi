---
"mipi": patch
---

MIPI-260: A bot working for MiPi can check who it is signed in as on Cloudflare.

**Fixed**

- Cloudflare's `whoami` counts as a read, like its `docs`. It only returns the signed-in account, but MiPi took it for a change, so "ask cloudy if it can reach Cloudflare" was refused when the bot's chat held private data.
- Unchanged: Cloudflare's `search` and `execute` run code and still count as changes.

**Pi Durable**

- None.

**Migration**

- Nothing to do.
