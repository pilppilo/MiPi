---
"mipi": minor
---

MIPI-155: Send images from web chat on staging.

**Added**

- Attach up to four images sharing 2 MiB after resizing. Open fitted pictures in the transcript.

**Changed**

- Image-bearing transcript pages and queue updates use placeholders. The browser requests each picture separately.

**Fixed**

- Search and background memory discard raw entries as they scan.

**Pi Durable**

- Ledger L23 records the model image defaults and the dispatch check after request hooks.

**Migration**

- None. Fitted images use standard inline message parts.
