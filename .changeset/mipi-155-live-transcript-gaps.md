---
"mipi": patch
---

MIPI-155: Recover missed live transcript entries in web chat.

**Added**

- Resume a previously opened conversation from the last entry the browser received.

**Changed**

- Preserve entry splices when a watch update also contains streamed reply content.

**Fixed**

- Fill gaps automatically through bounded history pages. A failed page can still be retried manually.

**Pi Durable**

- Use Pi Durable's public watch resume cursor and transcript gap reader.

**Migration**

- None.
