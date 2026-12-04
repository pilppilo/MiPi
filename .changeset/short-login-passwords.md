---
"mipi": patch
---

MIPI-109: a site login's password can be shorter than 8 characters.

**Fixed**

- A site login with a password under 8 characters was refused before MiPi ever tried to sign in, whether the password was stored in MiPi or in Bitwarden. A site login's password can now be any length the site allows, as long as it isn't empty and has no line breaks. Header secrets (tokens), model provider keys and the "secret needed" card still need at least 8 characters.
- Vault refusals now name the rule that was broken, never the value or its length: "the value is empty" or "the value is shorter than 8 characters". A value Bitwarden returns that MiPi can't use reads "Bitwarden returned a value MiPi can't use: …" instead of the confusing "can't scrub safely: … so scrubbing it never changes ordinary text".

**Changed**

- The scrubber replaces a form of a secret shorter than 8 characters only where it stands alone, with no letter, digit or underscore right before or after it. A short password inside a longer word is left, so it doesn't blank ordinary text. Forms of 8 characters or more are replaced everywhere, as before. Session cookies under 8 characters are still never scrubbed.
- The Vault form takes a short password for a built-in site login and warns that it is easier to guess and only hidden where it stands alone. Bitwarden references and header types keep their rules.
- The vault tools tell the assistant to point the owner to **Vault → Add secret → Type: Site login** for a website, not to ask for cookies or say it can't sign in.

**Pi Durable**

- None.

**Migration**

- None. Stored secrets are unchanged.
