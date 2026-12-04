---
"mipi": patch
---

MIPI-106 (Vault 8): site logins. MiPi signs in to a website with a username and password, so the owner never copies cookies by hand.

**Added**

- **Site login**, a new kind of bot secret (category `site-login`). Its value is the password, which can be stored in MiPi or in Bitwarden. Its policy carries a generic description of the login form: an optional login page, the form's address, the field names, an optional CSRF rule (from a cookie or a hidden input, sent back as a field or a header) and an optional session cookie as the success check. No site is named in code.
- When a bot uses it, `fetchWithSecret` signs in after every policy check and any approval. It keeps the session's cookies in memory only, updates them from `Set-Cookie`, and sends them as `Cookie`. On a 401, a 403 or a redirect to the login page it signs in once more and retries.
- A login that asks for a CAPTCHA, a bot challenge or a second factor refuses with that reason and points to the browser route (Vault 9). A wrong password or a missing CSRF token refuses with a clear reason. No refusal holds the password or a cookie value. `vault.login_failed` appears in Diagnostics.
- Responses are scrubbed of the password and every session cookie value. `Set-Cookie` is never shown.
- The Vault space has a **Site login** type. The card asks for the site, the username and the password. The form's details sit under Advanced, with defaults: `https://<site>/login`, fields `username` and `password`. A saved site login stays one, and a header secret can't turn into one.

**Fixed**

- When a vault provider (Bitwarden) returns a value MiPi can't scrub, the refusal now names the rule it broke (line breaks, too short, too long), never the value.

**Pi Durable**

- None.

**Migration**

- None. `login` is a new optional policy field. A site login is stored with an injection template that has no `{}`, so a build from before this release reads it as an invalid policy and refuses to use it. It can't send the password anywhere.
