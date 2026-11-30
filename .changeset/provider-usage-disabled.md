---
"mipi": patch
---

COD-272: models and providers slice 4. A provider the owner turned off stays quiet, and so does an OpenCode Go with no key.

**Fixed**

- The usage meter skips a provider that a setting turned off, as the live model list already did. Its figures aren't read, shown or used for a limit's reset, even with a key still in the Vault or a binding. Turned back on, it's read as usual.
- With no key for OpenCode Go (no Vault key and no `OPENCODE_API_KEY`), its live model list is empty: no request goes out and no failure shows, so another active provider's models stay the only ones in the pickers. OpenCode Go still appears as a provider, so its key can be added. A blank key counts as no key.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- Nothing stored changes. Not one-way.
