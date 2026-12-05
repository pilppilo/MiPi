---
"mipi": patch
---

MIPI-111: with several accounts for one site, the assistant asks which one to use.

**Changed**

- `vault_list` now shows each site login's username next to its name, category and hosts, so the assistant can tell two accounts on one site apart. Header secrets are unchanged. The password, a provider reference and the login form's settings are never listed.
- The vault tools tell the assistant to ask which account to use when more than one site login could be for the site (variants such as `www.reddit.com` and `old.reddit.com` count as one site) and the owner didn't name one, listing each login's name and username. It never picks one silently. The guidance is static text, so the prompt stays cache-stable.
- An approval card for a site login names the account, for example "Use Reddit (alice) for GET www.reddit.com/…". Cards for header secrets are unchanged.
- A site login's username is display metadata, not a secret: it isn't hidden in page text. The password and the session's cookies stay hidden.

**Pi Durable**

- None.

**Migration**

- None. Stored secrets are unchanged.
