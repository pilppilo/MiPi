---
"mipi": patch
---

MIPI-118 PR 3c: the browser lives in the Workbench. MiPi works in its cloud browser from chat, and the owner watches it, takes it over and hands it back in the bot's Workbench. Settings → Browser keeps only the setup.

**Added**

- The Workbench's Browser (capability `browser`): the Workbench shows **Activity** or **Browser**, and `?space=workbench&view=browser` links straight to it. The Browser holds Start and Stop, the browser's status and this month's hours, and the browser itself. You watch it read-only until you tap **Take over**, which gives you the mouse and keyboard; **Done** hands it back. The Browser tab's dot shows any bot's "needs you" card, since it is your one browser, and an archived chat open beside it doesn't lock it. An archived chat's card is left out of the Browser: MiPi can't answer it, and it times out on its own.
- While you have the browser, MiPi's browser tools wait: they refuse plainly, before any card. Your take-over is kept in storage (`app_browser_takeover`, not exported), so it survives the agent hibernating. It ends on Done or Cancel (from the Workbench or from Chat), when the card times out, on Stop (even when the stop itself fails), on the cap stop, on a switch of browser, and once no browser runs (an idle stop, a crash). A view opened while you had the browser stops carrying your input the moment it ends, even in another tab or on another device, and one that opens just as you hand back opens read-only: the sandbox itself keeps whether you have the browser.
- `browser_ask_owner`: when a page needs you (a sign-in, a 2FA or verification code, a CAPTCHA, a passkey, an account picker), MiPi asks with a "needs you" card in chat and in the Workbench. The card names the tab's real site, which a page can't change. You get a notice wherever MiPi reaches you that names only the site: no address, link or page text. You take over in the Workbench's Browser and tap Done, and MiPi carries on from the page you left. For a step done elsewhere (a push to your phone, a link in an email), tap Done without taking over. Cancel tells it you won't. It waits 30 minutes.
- Turning the browser on from chat: with the browser off in Settings and one on this lane, `browser_open` asks with a "Turn on the browser" card instead of refusing. Turn on chooses it in Settings → Browser and opens the page; Keep off leaves it off. Details shows the whole step (a query). When the chat holds private data (the egress lock, MIPI-119), the same card shows the lock's warning in full, so you're asked once. Reading, clicking or typing with the browser off refuse plainly, since no page is open yet, and once this month's hours are used `browser_open` refuses with the limit instead of asking.
- Chat shows "Using the browser · ‹site›" while a run uses the browser: a browser call running, or one that worked (not one refused, denied or waiting on a card); tapping it opens the Workbench's Browser. Links to another bot keep `&view=browser`.
- `POST /api/browser/takeover` and `POST /api/browser/release` (Done or Cancel, answering a `browser_ask_owner` card).

**Changed**

- Settings → Browser is setup only: the browser (Off or Cloud browser), the screen, the meter and the monthly limit. Start, Stop and opening the browser moved to the Workbench.
- The browser is called "Browser" everywhere you read it: "Live View" is gone from Settings, the Workbench and the error messages.
- The browser's view (`/api/browser/view/*`) is shown only inside MiPi's own page: it may be framed by MiPi alone (`frame-ancestors 'self'`, `X-Frame-Options: SAMEORIGIN`), and it refuses requests not marked same-origin, so it no longer opens in a tab of its own or from a bookmark. While you only watch, the sandbox reads what the viewer sends as a stream, message by message across frames, and passes on only whole screen requests: keys (QEMU's extended key events too), the pointer, the clipboard and screen resizes never reach the browser, and a view that sends anything it can't read is closed rather than guessed at. Watching doesn't keep the browser awake. The view's WebSocket upgrade carries nothing of the backend's but its subprotocol.
- `POST /api/browser/live-view` checks the month's hours first, and `POST /api/browser/start` looks at the meter even when a slow start is still coming up, so the meter's wake is armed. Stopping goes on to the other backends when one fails. Start, Stop, saving Settings → Browser, Take over and Done run one at a time, so a Stop or a switch to off can't be undone by a take-over or a start still in flight. An open Browser looks every 15 seconds, again as Settings closes, and asks for a new view link only when the browser or your take-over changed. A look that answers clears an earlier look's error.
- The browser playbook asks the model to call `browser_ask_owner` at a sign-in, a code or a CAPTCHA, instead of stopping.

**Fixed**

- Nothing.

**Pi Durable**

- No version or ledger change.

**Migration**

- None. Not one-way: an older build ignores the new table and the new approval field.
