---
"mipi": patch
---

MIPI-118 (PR 3d): sign in to sites in the cloud browser with a Vault login.

**Added**

- `browser_sign_in`: MiPi signs in on the sign-in page open in the cloud browser with a site login from the Vault. The password goes from the Vault straight to the browser, which types it into the page's own form and sends it; the assistant never sees it and nothing keeps it. Two-step sign-ins (the username, then the password, as Google and Microsoft show them) are filled in both. A code, CAPTCHA, passkey or single sign-on still goes to you with `browser_ask_owner`. Offered on MiPi (`main`) only, like the other browser tools.
- The approval card names the login, its account (so two accounts on one site can be told apart) and the site and page. Since MiPi reads the page first, a sign-in it opened always asks and never remembers the site; one on a page you opened yourself follows the login's access setting. An approval is for that page, tab and browser run: if any changed, or you took the Browser over (even if you handed it back), while the card waited, MiPi types nothing.
- The cloud browser finds the fields in the page itself (never a field the assistant points at), types only on the login's exact `https` site, puts a password only into a password field, and checks the site, the field and that the field still has focus just before typing. It stops if the page starts loading another one meanwhile.
- After a sign-in, until the page loads another document, reading the page hides what was typed into its fields, the text under them included (all but the username), and a screenshot is refused if the password could show, as after a "Show password" button. A script that only rewrites the address (`pushState`, a `#hash`) doesn't end it. This survives the sandbox restarting between calls, and is recorded before the password goes in.
- MiPi sends the sign-in once: with the login form's own submit button when it has one (never one of another form, and never an untyped button before the password field), otherwise with Enter. Never both, so a form a script sends with a slow answer isn't sent twice.
- The username is looked for in the password's own form, never in another form on the page (a newsletter box). On a page that asks for the username alone, only a field that says it takes one is filled; a plain text box isn't, and several that could be are refused.
- Each browser sign-in is audited (`browser_sign_in`, method `BROWSER`), approved, allowed, refused or denied.

**Changed**

- When a site needs a real browser to sign in, MiPi's message now points at the browser sign-in, not at a browser that "isn't turned on". The `vault_request_login` description and the browser playbook say the same.
- A request with a Vault secret and a browser sign-in share one set of checks, approvals, decryption, provider lookup and audit (`Vault.#gate`, `#decryptValue`, `#resolveValue`), so the two can't drift.

**Fixed**

- None.

**Pi Durable**

- No version or ledger change. The sign-in's approval binding uses the public `api.memo`, `api.wake` and `readSignal`.

**Migration**

- Not one-way. The unused cookie sign-in (`BrowserSignIn`, `BrowserCookie`, `BrowserSessions` and its gate) is removed; no build writes `app_browser_sessions` now, and a table an older build made stays out of exports. A new unexported table, `app_browser_takeover_epoch`, counts the owner's take-overs. Nothing to do.
