---
"mipi": patch
---

**Added:** In Settings → Models & Providers → Fetch available models, review changed effort levels for selected models. Choose “Use provider efforts” for each change you want and save the provider. A refresh alone does not change your settings.

**Changed:** A complete effort list published by the provider is shown separately from the current settings. Lists with only model IDs do not count as effort updates. Available-model checkboxes display the efforts they actually select, with any published difference shown in the separate review group.

**Fixed:** If a provider’s catalog now includes an ID you previously added by hand, that model remains editable and appears once. When the saved API and endpoint match the catalog route, MiPi uses that route’s request format, including DeepSeek’s thinking and token fields. Saved models keep their existing API and endpoint. Removing such a custom model removes the overlapping ID from the picker too, even when Go still uses its default catalog. Unchecking and rechecking before Save restores any edits you staged.

**Pi Durable:** No dependency bump. Updated ledger L16 and L20.

**Migration:** No stored format changes.
