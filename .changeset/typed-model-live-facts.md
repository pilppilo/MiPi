---
"mipi": patch
---

MIPI-150: a model added by typing its ID gets its real limits and thinking levels from the provider's live list.

**Fixed**

- **Typed model IDs.** Adding a model by typing its ID in Settings → Models & Providers used to look it up only in the catalogs shipped with MiPi. A model those don't know (such as OpenCode Go's Muse Ember 1.1 Free) fell back to 128,000 context, 16,000 output and, once thinking was switched on, a default level list that includes Off. A model that can't turn thinking off then failed its first message in every new chat that started on Off (`reasoning_effort 'none' is not supported`). The form now asks the provider's live model list first, and uses the shipped catalogs only when the list can't be read or doesn't have the ID.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None in code. A model already saved with the wrong levels keeps them: open it under Settings → Models & Providers and untick **Off** (or remove and add it again).
