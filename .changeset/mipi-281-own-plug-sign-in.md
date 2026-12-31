---
"mipi": patch
---

MIPI-281: Signing in to a plug no longer gives up at the first metadata address.

**Fixed**

- **Finding a service's sign-in.** When the first standard address for an authorization server's metadata redirects, MiPi tries the next one instead of refusing. It still never follows the redirect. Metadata that names another issuer or doesn't offer PKCE with S256 is still refused.
- **Long sign-in pages.** A service that refuses with a page over 64 KiB no longer hides where its sign-in is.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None. Plugs and their sign-ins are stored as before.
