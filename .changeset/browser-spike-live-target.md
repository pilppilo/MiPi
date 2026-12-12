---
"mipi": patch
---

MIPI-118: the staging spike harness uses the browser tab Chrome actually has. Production is unchanged.

**Fixed**

- Start failed with "attach: No target with given id found": the tab id from Browser Run's `acquire` list was stale by the time the harness attached. Start now asks Chrome for its pages (`Target.getTargets`), opens one when there is none, and uses that id for attach, the handoff and Live View. If attach still fails, the error lists both sets of ids.
- `Cloudflare.handoff` and `Cloudflare.getHandoffState` are sent browser-level with the `targetId`, as Cloudflare's Human in the Loop docs send them, so the handoff state answers even when the page can't be attached.
- Cookies are read from the sign-in tab's own browser context (`browserContextId`).
- Start and state each use one connection, with no close and reconnect in between. A script redirect during Start's address check no longer ends the session. State, Live View and the frame-header check fall back to the first live tab when the remembered one is gone, and say so.
- Once the connection has ended, later commands fail at once. A missing WebSocket reports Browser Run's HTTP status, and every call names its step in an error.
- A read that stopped at another host says "stopped" with the reason instead of "signed out". The candidate check accepts `www.` and the apex as the same site. The page suggests a JSON read address, and notes that `*.site` doesn't cover `site`.

**Changed**

- Nothing outside the staging harness.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None.
