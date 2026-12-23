---
"mipi": patch
---

MIPI-185: `pi-env uninstall` on a paired PC signs it out of MiPi.

**Added:** `POST /v1/oauth/revoke`, which `pi-env uninstall` calls from pi-env 1.11.0 and without which it removes nothing. It ends the PC's access at once, also while Computers is off. The PC stays in Settings → Computers as revoked, with its name and folders, until you remove it.

**Changed:** Nothing.

**Fixed:** Nothing.

**Pi Durable:** No version change (1.10.0, whose `uninstall` never calls this). Ledger L25 records the request.

**Migration:** None. Not one-way. No Cloudflare Access change: the `v1/oauth` Bypass app covers it.
