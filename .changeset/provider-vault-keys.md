---
"mipi": patch
---

**Added**

- Store model provider API keys in an isolated, encrypted Vault tier. Add owner-only HTTP routes to save, rotate, delete, and test provider credentials.

**Changed**

- The model seam checks the Vault before falling back to Worker bindings. Model options publish the credential source. The deploy guard protects Vaults with provider keys even when they have no bot secrets.

**Pi Durable**

- Ledger L1 records the Vault-first credential resolver and Worker binding fallback.

**Migration**

- Existing Vault data and Worker bindings continue to work. Older builds ignore provider rows and only count bot secrets in their lane-key guard. Keep the same lane key if rolling back to a build from before this change.
