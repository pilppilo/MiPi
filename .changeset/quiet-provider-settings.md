---
"mipi": patch
---

**Changed:** Models & Providers now has separate Providers, Defaults and Compaction tabs. Configure providers and chosen models in one editor, discover models on demand, and confirm provider deletion before applying it.

**Fixed:** An Add Provider draft keeps its selected provider when the list refreshes, including after an Apply rolls back a new key. You can correct a refused model change and retry the remaining steps. Moving an enabled provider requires a replacement key unless the shipped endpoint has a Worker key. Base URL errors reveal the input that needs attention. Locked Vaults still allow key removal. Apply checks the expected endpoint before saving a Vault key and lets you discard refused model removals. Fetch available models preserves the typed key if a concurrent provider edit blocks discovery.

Applying provider settings preserves model selections saved in another tab when the selection is untouched.

A retried Apply checks the saved provider settings before writing, including before it removes a Vault key or saves models. If another tab changed them, reopen the editor to keep the newer settings and Vault key.

**Pi Durable:** None.

**Migration:** None.
