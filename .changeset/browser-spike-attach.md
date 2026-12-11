---
"mipi": patch
---

MIPI-118: the staging spike harness reaches the browser's page through one browser-level connection, and its errors name the step that failed. Production is unchanged.

**Fixed**

- Start failed on staging with "the browser connection closed": the harness opened a second, page-level connection (`connectSession` with a `targetId`), which Browser Run closed. It now uses only the browser-level connection, as Cloudflare's own examples do, and reaches the page with `Target.attachToTarget` (`flatten`). Page commands and events carry that page's session.
- A failed call now says which step failed (`acquire`, `connect`, `attach`, `Page.navigate`, `Cloudflare.handoff`, `getLiveView` and so on), and a dropped connection says how it ended (Browser Run's close code and reason, or a socket error).

**Changed**

- Nothing outside the staging harness.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None.
