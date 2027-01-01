---
"mipi": patch
---

MIPI-243: An old "Compaction failed" box no longer stays under a chat that works again.

**Fixed**

- When MiPi can't shorten a long chat in the background, the quiet chat shows nothing, since replies still work. With **Show system entries** on, it is a plain muted line, "Couldn't shorten this chat: … Replies still work.", in place of the red box, and it goes once a later turn starts, a later reply lands or MiPi tries again.
- The line gives the provider's own message instead of raw JSON, and a long one wraps on a phone.
- Unchanged: a failure that stops a reply still shows in every chat.

**Pi Durable**

- No version change, and no ledger change.

**Migration**

- Nothing to do. Only the web app changed.
