---
"mipi": patch
---

MIPI-141 (MIPI-118 Slice 1, before the spike): the groundwork for signing in through a real browser. No browser backend exists yet, so a sign-in that needs one still refuses with the browser route.

**Added**

- **Browser logins.** A `site-login` can be `login.mode: "browser"`: no password (its stored value is empty), form action or field names, with the same policy, `vault_list` entry, audit and secret ID as any login. A use refuses with the browser route before any approval card or decryption. An edit never turns a form login into a browser login or back. Settings → Vault lets the owner edit a browser login’s name and access or delete it.
- **Site sign-in memory** (`app_site_signin`, `src/agent/site-signin.ts`): per host, the method confirmed by a successful read, the login page, approved sign-in provider hosts (exact or `*.host`) and `needsOwner`. It holds no secret and is exported. It is only recorded for now; a browser backend will read it to pick the method.
- **Browser sessions and the monthly meter** (`src/agent/browser-sessions.ts`): `app_browser_sessions` keeps the three deadlines apart (takeover link, idle, owner's wait), reconciles on wake instead of closing at startup, closes idempotently and bills each session once into `app_browser_meter` per UTC calendar month. The browser gate (`admit`, re-exported from `gates.ts`) holds a new browser past the month's hours (default 10) or the browsers at once (default 1, at most 3).
- **The browser seam's types** (`src/agent/browser.ts`): backend, session, guard, takeover and cookie shapes. No backend implements them yet.

**Changed**

- **The GET probe.** Before POSTing a login form, MiPi now requires the login page to hold a `<form>` with a password field. A page with none (built with JavaScript), or a 404 or 410, refuses with the browser route and sends no form, so a site never sees a failed sign-in it could lock the account for. A sign-in refusal now says whether the site plainly needs a browser (a CAPTCHA, bot challenge, code field, no form, or a sign-in sent to another host); a wrong password doesn't. A redirect from the login page to a public HTTPS provider routes to the browser without following the redirect. A username-first page with no password input also takes the browser route. A login configured without a page can still POST directly.

**Fixed**

- Browser usage stops accruing at the idle or takeover deadline. Expired sessions free their concurrency slots before reconciliation and are billed only once.
- A sign-in redirected to another host, from the login page or after the form is sent, takes the browser route only when MiPi may fetch that host: plain `http`, an IP address, a local name or MiPi's own address (`ownHosts`) is refused outright.
- Settings → Vault: a server refusal about a browser login's sign-in settings no longer leaves the login's page stuck behind a sign-in page it doesn't have.

**Pi Durable**

- None. No ledger changes.

**Migration**

- New tables `app_site_signin`, `app_browser_sessions` and `app_browser_meter` are made when the vault opens; an older build ignores them. Exports skip `app_browser_sessions`. A browser login saved on this build reads as an invalid item on an older one, which refuses to use it.
