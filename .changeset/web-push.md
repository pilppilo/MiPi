---
"mipi": minor
---

MIPI-134: notifications on your devices while the web app isn't on screen (Web Push).

**Added**

- **Web Push.** With a lane's VAPID keys set, **Settings → General → Notifications** turns on push for a device, sends a test, and lists and removes devices. While no MiPi tab is on screen, a device is alerted when a reminder or a bot's wake answered in a web chat, a request waits for approval, the daily run or spend cap is reached, a provider's usage limit is hit, or a model was retired. A notification names the bot and the kind of event only ("Reminder from Garden", "Bank bot needs your approval"), never what was said; tapping it opens that chat. Ordinary web chat replies don't alert yet.
- The Web Push door (`src/doors/web-push/`): alert-only, it encrypts each notification for its device (RFC 8291) and signs it as MiPi (VAPID, RFC 8292) with Web Crypto alone, from a durable outbox that retries a busy push service, removes a device whose service says it's gone, refuses redirects and non-public or own addresses, and gives up after a day. `/api/push` routes (owner only, same-origin, no-store) manage devices; a device's keys and push address never reach the WebSocket or Settings.
- `pnpm vapid:keys` makes a lane's key pair.
- `presence.visible` (command and capability): the web app tells the agent when its page is hidden.

**Changed**

- A hidden tab no longer counts as the owner watching: approval notices and alerts go out while every MiPi tab is in the background, as when none is open.
- A notice for the owner (caps, limits, approvals, retired models) now goes to every door that knows where the owner is, plus Web Push, rather than only the first door. Today Telegram is still the only such chat door, so nothing doubles.
- The service worker shows pushed notifications and opens their chat; it still has no `fetch` handler and caches nothing.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- Optional: to turn Web Push on for a lane, add the secret `VAPID_PRIVATE_KEY` and the variables `VAPID_PUBLIC_KEY` and `VAPID_SUBJECT` to its GitHub Environment (`docs/web-push.md`). Without them nothing changes.
- New session documents `app.web-push` and `app.web-push-outbox`; an older build ignores them, so rolling back is safe. The fixture capture seeds both, for the next release's fixture.
