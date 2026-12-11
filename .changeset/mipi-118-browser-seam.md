---
"mipi": patch
---

MIPI-118 PR 3a: MiPi can use a real browser. The browser seam becomes browse-and-act, the cloud sandbox's container is its first backend over the DevTools protocol, and MiPi gets five browser tools.

**Added**

- `browser_open`, `browser_snapshot`, `browser_click`, `browser_type` and `browser_screenshot` (the `browser` built-in), offered on `main` only.
  - Opening takes public http(s) addresses only (`refusedUrl`). After every call, snapshots and screenshots included, the tab's address is checked again, MiPi's own hosts too. A page that ended up somewhere refused is left for `about:blank`, and nothing from it is returned.
  - A snapshot is the page's accessibility tree as text, with refs (`[e12]`) for clicking and typing. A click that opens a new tab moves the browser to that tab, closes the old one and says so. A page that fails to load is reported as a load failure.
  - A screenshot is a viewport JPEG of at most 250 KB.
  - All five are untrusted, and page text is fenced. Unexpected failures are named without their internal text.
  - Only an owner's own turn (web, Telegram) may use the browser: a relay or bot message, a reminder or a plug's wake is refused, since the browser is shared with the owner's Live View. Opening, clicking and typing are `writesOutside`, and are refused under the egress lock (MIPI-119) until the chat is reset; reading the open page stays allowed.
  - Each tool has its own name for the owner: Open web pages, Read web pages, Click on pages, Type on pages, Page screenshots.
- The cloud browser backend (`cloudflare-sandbox`): `MipiSandbox` drives Chromium over the DevTools protocol, using only the `Target`, `Page`, `Accessibility`, `DOM` and `Input` domains. `Runtime` is refused in code. Clicks and keys go through `Input`, as a person's would.
  - Browser calls run one at a time. Only `browser_open` starts a stopped browser; reading, clicking or typing in one refuses instead of paying for a start, and a start that isn't ready is refused. It sleeps after 10 idle minutes, as before.
  - Snapshot refs are cleared whenever they could point at the wrong page: the browser stopped or started, the working tab changed, or a click or submit moved the tab to another address.
  - A navigation within the page doesn't wait for a load, and an iframe loading doesn't hold up an open, a click or a new tab. An open or a click whose navigation aborts, is blocked, answers 204 or starts a download stops waiting as soon as the main frame stops loading.
  - A page Chromium couldn't load is reported from the main frame (its error page), not from the history, which keeps the address asked for.
  - The screenshot's address is read after its pixels.
- The browser image: Chromium listens for DevTools on loopback, relayed on port 9223 for the Durable Object, with no `--enable-automation` and no `--remote-allow-origins`.
  - A managed policy blocks `file://`, `chrome://`, `devtools://`, `view-source:`, loopback hosts and the sandbox's own ports (5900, 6080, 9222, 9223) on any host, so `127.0.0.2` and the container's own address can't reach them either.
  - websockify accepts the Live View's WebSocket only with the Origin the Durable Object sends (`ExpectOrigin`), so a page can't drive the VNC desktop. The image build fails if websockify lacks it.
- `MipiExtension.browserBackends`, with the lane's bindings of any type reaching a backend through `readBinding`. A backend whose binding is missing is off, and the tools say so.

**Changed**

- `src/agent/browser.ts` is the browse-and-act seam. The sign-in types stay for PR 3c, as `BrowserSignIn`.
- `main`'s tool list gains the five browser tools, so MiPi's prompt prefix changes once. On production, which has no sandbox binding, they refuse with "No browser is set up on this MiPi".

- Known limitation: a page's own dialog (`alert`, `confirm`, `beforeunload`) isn't answered yet, and holds browser calls until their timeout (PR 3b/3c).

**Fixed**

- Nothing.

**Pi Durable**

- `bool` from pi-schema is now re-exported through `src/agent/pi/schema.ts` (covered in `test/contract.test.ts`). No version or ledger change.

**Migration**

- None. No Durable Object class and no `exports` change. The staging deploy rebuilds the container image (it adds `socat` and the policy file).
