---
"mipi": patch
---

**Added:** Pair a computer with the short code that pi-env shows. Review the request in Settings and optionally name a new computer before approving. The lane serves Linux and PowerShell installers that verify the pinned upstream archive.

**Changed:** New PCs pair through the device flow. A revoked PC can still use its bound recovery code.

**Fixed:** An approved re-pair keeps the existing computer ID, name and folders, and replaces the previous grant.

**Pi Durable:** Ledger L25 records the pi-env 1.10.0 device flow and installer contract.

**Migration:** For each Access-enabled lane, widen the pairing app to `v1/oauth` and add a `v1/pair` Bypass app. Pending device codes are private and expire after five minutes.
