---
"mipi": patch
---

MIPI-155: Recover missed live transcript entries in web chat.

**Added**

- Resume a previously opened conversation from the last entry the browser received.
- Record image request sizes before transport in staging diagnostics.

**Changed**

- Preserve entry splices when a watch update also contains streamed reply content.

**Fixed**

- Fill live gaps automatically through bounded history pages. Search jumps keep the middle of the transcript unloaded until requested.

**Pi Durable**

- Use Pi Durable's public watch resume cursor and transcript gap reader.

**Migration**

- None.
