---
"mipi": patch
---

MIPI-118 PR 3a: MiPi can use a real browser. The browser seam becomes browse-and-act, the cloud sandbox's container is its first backend over the DevTools protocol, and MiPi gets five browser tools.

**Added**

- `browser_open`, `browser_snapshot`, `browser_click`, `browser_type` and `browser_screenshot` (the `browser` built-in), offered on `main` only. Opening takes public http(s) addresses only (`refusedUrl`), and every address the browser lands on is checked again; a page that ends up somewhere refused is left for `about:blank`. A snapshot is the page's accessibility tree as text, with refs (`[e12]`) for clicking and typing. A screenshot is a viewport JPEG of at most 250 KB. All five are untrusted, and page text is fenced. Under the egress lock (MIPI-119) opening, clicking and typing are refused until the chat is reset; reading the open page stays allowed.
- The cloud browser backend (`cloudflare-sandbox`): `MipiSandbox` drives Chromium over the DevTools protocol, using only the `Target`, `Page`, `Accessibility`, `DOM` and `Input` domains. `Runtime` is refused in code. Clicks and keys go through `Input`, as a person's would. The browser starts on the first call and sleeps after 10 idle minutes, as before.
- The browser image: Chromium listens for DevTools on loopback, relayed on port 9223 for the Durable Object, with no `--enable-automation` and no `--remote-allow-origins`. A managed policy blocks `file://` and loopback hosts.
- `MipiExtension.browserBackends`, with the lane's bindings of any type reaching a backend through `readBinding`. A backend whose binding is missing is off, and the tools say so.

**Changed**

- `src/agent/browser.ts` is the browse-and-act seam. The sign-in types stay for PR 3c, as `BrowserSignIn`.
- `main`'s tool list gains the five browser tools, so MiPi's prompt prefix changes once. On production, which has no sandbox binding, they refuse with "No browser is set up on this MiPi".

**Fixed**

- Nothing.

**Pi Durable**

- `bool` from pi-schema is now re-exported through `src/agent/pi/schema.ts` (covered in `test/contract.test.ts`). No version or ledger change.

**Migration**

- None. No Durable Object class and no `exports` change. The staging deploy rebuilds the container image (it adds `socat` and the policy file).
