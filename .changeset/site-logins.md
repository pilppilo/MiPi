---
"mipi": patch
---

MIPI-106 (Vault 8): site logins. MiPi signs in to a website with a username and password, so the owner never copies cookies by hand.

**Added**

- **Site login**, a new kind of bot secret (category `site-login`). Its value is the password, which can be stored in MiPi or in Bitwarden. Its policy carries a generic description of the login form: an optional login page, the form's address, the field names, an optional CSRF rule (from a cookie or a hidden input on the login page, sent back as a field or a header) and an optional session cookie as the success check. A login is for exactly one host. No site is named in code.
- When a bot uses it, `fetchWithSecret` signs in after every policy check and any approval, within the request deadline. It keeps the session's cookies in memory only, updates them from `Set-Cookie`, and sends them as `Cookie`. The session ends when the secret is edited or deleted, or when the login settings or the resolved password change (a password rotated in Bitwarden too).
- **When the site signs MiPi out:** a redirect to the login page, a 401, or a 403 on a read makes MiPi sign in once more and retry. A change answered 403 is returned as it is and never sent twice. After a fresh sign-in (a cold start or a retry), a 401 or 403 is the site's real answer and is never resent, and a redirect back to the login page fails at once.
- **When a sign-in fails:** the form's answer is judged in order, and MiPi refuses with the reason:
  - a CAPTCHA, a bot challenge (`cf-mitigated`) or a one-time-code field points to the browser route (Vault 9)
  - a status of 400 or more
  - a redirect back to the login page
  - a redirect to another host (single sign-on, a challenge) when no session cookie is named

  Only after those is it a sign-in, and only if the form itself set the session cookie (or any live cookie when none is named). A cookie from the login page doesn't count. Hidden inputs are read by whole attribute (`data-name` is never `name`), and the login page's redirects are checked as written, as the vault's own requests are. Words about 2FA only explain a failure, and no refusal holds the password or a cookie value. `vault.login_failed` appears in Diagnostics.

- **Scrubbing:** responses are cleaned of the password and of every cookie value the session has seen, including ones rotated or cleared during the call, longest first. `Set-Cookie` is never shown.
- **The Vault space** has a **Site login** type. The card asks for the site, the username and the password. The form's details sit under Advanced, with defaults: `https://<site>/login` (at the custom port, if one is set), and fields `username` and `password`. With a form address, no login page and no CSRF rule, the form is POSTed directly and no page is loaded first. A saved site login stays one, and a header secret can't turn into one. The vault itself enforces this on every policy write, not only the form.

**Fixed**

- When a vault provider (Bitwarden) returns a value MiPi can't scrub, the refusal now names the rule it broke (line breaks, too short, too long), never the value.

**Pi Durable**

- None.

**Migration**

- None. `login` is a new optional policy field. A site login is stored with an injection template that has no `{}`, so a build from before this release reads it as an invalid policy and refuses to use it. It can't send the password anywhere.
