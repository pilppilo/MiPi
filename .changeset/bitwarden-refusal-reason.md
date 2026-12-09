---
"mipi": patch
---

MIPI-125: say why Bitwarden refused the API key.

**Fixed**

- Connecting Bitwarden with a valid key could only say "check the client_id and client_secret". The message now gives Bitwarden's own reason (such as `invalid_client` or a device check) and the server that refused it, since an EU or self-hosted account's key is refused by bitwarden.com as if it were wrong. The same reason shows when a connected key stops working. Nothing secret is repeated.

**Pi Durable**

- None.

**Migration**

- None.
