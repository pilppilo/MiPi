---
"mipi": patch
---

MIPI-118 PR 3b: Settings → Browser and one container-hours meter. The browser is off until the owner picks it, its container hours are counted and capped each month, and its Live View moves from the spike pages into MiPi.

**Added**

- Settings → Browser in the web app (capability `browser`): choose the browser (Off, or "Cloud browser" where the lane has one), the screen for the next start (desktop 1280×800 or phone 412×915), and the monthly hour limit (1 to 744, default 50). It shows this month's hours (UTC) on a meter, the browser's status, Start and Stop, and an Open Live View link while it runs.
- `/api/browser` behind the owner's sign-in: `GET /api/browser`, `PUT /api/browser/settings`, `POST /api/browser/start`, `/stop` and `/live-view`, and the Live View at `/api/browser/view/*`. Changes need both browser origin signals. The Live View page may be reloaded or bookmarked but not opened from another site, and its WebSocket must carry this site's Origin. Nothing the Live View answers can set a cookie on MiPi's origin. The Live View link is only in the start and live-view answers; it is never stored, logged or sent to a door.
- One container-hours meter: the sandbox records each container run from start to stop, its 10-minute idle tail included; the agent bills each ended run once into `app_browser_meter` and acknowledges it. `app_browser_runs` keeps the billed run ids so a lost acknowledgment never bills twice; it isn't exported.
- At 80% of the month's hours the owner is told once (wherever they can be reached, as the spend cap's notice). At 100% the browser tools refuse and a running browser is stopped, so a forgotten Live View can't spend past the cap. While a browser runs, the agent's alarm looks at both points. When a backend doesn't answer, or a stop at the cap fails, the agent looks again in a minute, backing off to 15 minutes while it keeps failing, so the notice and the stop are never dropped. An idle stop in the sandbox that fails keeps the run recorded and tries again in a minute.
- The admin status (`adminStatus`) reports the browser's billed hours this month, its limit and the chosen backend, without asking the backend.
- Page dialogs (`alert`, `confirm`, `prompt`, "leave this page?") are answered at once: leaving a page is allowed, every question is answered no. Opens and clicks no longer wait 15 seconds on one.

**Changed**

- The browser tools use the backend chosen in Settings → Browser, not the first one on the lane, and refuse in plain words when it's off, not on this lane, or out of hours. These checks run before any approval card and again after one is answered, so the owner is never asked about a step that can't run.
- The container stops after 10 minutes with no browser call and no input from the owner in the Live View: keys, the pointer and the clipboard count, even sent in one frame behind an update request; the screen updates noVNC asks for don't. An open Live View tab alone no longer keeps it running.
- The browser seam: a backend now reports its runs and can serve a Live View (`BrowserLifecycle`, `BrowserLiveView`), and `open` takes the screen to start on. `BrowserBackends.current` is gone.

**Fixed**

- Nothing.

**Pi Durable**

- No version or ledger change.

**Migration**

- Staging: the browser tools refuse after this deploy until the owner picks "Cloud browser" in Settings → Browser.
- Removed both spike pages (`/api/spike/browser`, `/api/spike/sandbox`) and staging's Browser Run binding (`BROWSER`). `/api/spike/probe` and the `MipiSandbox` class, binding and container stay.
- Not one-way: an older build ignores the new settings document and the new table.
