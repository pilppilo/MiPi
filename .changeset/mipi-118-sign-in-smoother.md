---
"mipi": patch
---

**Added**

- MIPI-118 detects a verification field after browser sign-in and directs MiPi to open the owner handoff card immediately.

**Changed**

- Entering a login on an owner-started task authorizes one browser sign-in with that login on that site in the same task, even after reading a page. The card explains this. HTTP read permissions are unchanged.

**Fixed**

- MiPi checks the Vault before handing off sign-in, omits read paths for browser logins and offers a new secure card for rejected credentials.
- Verification fields named in camelCase (otpCode, totpCode, mfaCode) start the code handoff, and the Vault audit keeps "only the username went in" when the login card covers that step.

**Pi Durable**

- No version or ledger changes.

**Migration**

- Adds covers_sign_in and sign_in_used to the unexported app_vault_ephemeral task table. Both default to zero. Existing cards gain no new permissions. Older builds ignore these columns.
