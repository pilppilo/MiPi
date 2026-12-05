---
"mipi": patch
---

MIPI-113: a refused provider value names its secret and, for a short header value, says how to fix it.

**Fixed**

- When a provider returns a value MiPi can't use, the refusal now names the secret ("Bitwarden returned a value MiPi can't use for Reddit: …"). For a header secret whose value is shorter than 8 characters, it adds that a header value must be a whole token or cookie, and that the owner can edit the secret in Vault and set its type to Site login if it holds a password. Seen on staging: a Reddit password kept under a header secret was refused, and the assistant guessed it needed a cookie and a browser.

**Pi Durable**

- None.

**Migration**

- None.
