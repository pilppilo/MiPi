---
"mipi": patch
---

**Added**

- Store model provider API keys in an isolated, encrypted Vault tier. Add owner-only HTTP routes to save, rotate, delete, and test provider credentials.

**Changed**

- The model seam checks the Vault before falling back to Worker bindings. The OpenCode Go usage readout uses the same order (after `OPENCODE_USAGE_KEY`, when set) and reads again as soon as the Vault key is saved or removed. Model options publish the credential source. The deploy guard protects Vaults with provider keys even when they have no bot secrets.

**Fixed**

- Use OpenRouter’s authenticated probe and refuse tests without credentials. Remove credentials when a custom provider is removed or its endpoint changes. A changed endpoint clears the old key before the change is committed, so a failed commit can't route the old key to the new endpoint; a removed provider's key goes once the removal is committed. Neither Vault write runs inside a Pi Durable commit, which can't roll it back. Allow locked-Vault credential removal through the owner DELETE route, which takes no body.
- Check streaming deltas without rescanning the full response on each token. Hold back the end of a streamed delta that could be the start of the provider key, in any form the scrubber knows, until the next delta settles it, so a key split across deltas never reaches an open tab in part. Refresh open tabs on key changes and report credential sources for disabled providers.
- A failed OpenCode Go usage read with the Vault key shows and records only a reason in MiPi's own words, never the error text, which can quote the upstream answer. The usage request refuses redirects, as the model list and the connection test already do.

**Pi Durable**

- Ledger L1 records the Vault-first credential resolver and Worker binding fallback. L16 also covers the provider auth and stream wrappers.

**Migration**

- Existing Vault data and Worker bindings continue to work. Older builds ignore provider rows and only count bot secrets in their lane-key guard. Keep the same lane key if rolling back to a build from before this change.
