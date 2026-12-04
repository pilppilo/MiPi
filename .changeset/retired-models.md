---
"mipi": patch
---

MIPI-105: chats on a model an update removed move to the default instead of failing every run.

**Fixed**

- After the Pi Durable 1.8.0 upgrade, chats set to OpenCode Go's `hy4-flash-free` failed every run ("No model is available"): pi-ai 1.8.0 dropped that model. When the agent opens, every conversation whose model a built-in provider's catalog no longer has (and the owner didn't add) now moves to the agent's default model, keeping its thinking level where the new model allows it. A retired default model goes back to the lane's model. The owner gets one notice naming the models and where to pick another (none when only subagents' conversations moved); Diagnostics logs `model.retired` (or `model.retired_blocked` when the default isn't available either, and nothing moves). A model that is only off (provider turned off, no key, not chosen) is never touched. The scan runs again only when the catalog changes.
- A built-in provider whose stored chosen list names a model pi-ai removed is no longer dropped whole (with its custom models) when settings are read back: the removed ids leave the list, reported. Saving such a list is still refused.

**Added**

- `test/fixtures/model-catalog.json` pins the built-in model catalog; `test/retired-models.test.ts` fails when pi-ai's differs. `pnpm upgrade:pi` prints what an upgrade removed and added (`node scripts/model-catalog.ts`, `--write` to re-pin).

**Pi Durable**

- No version change. Ledger: L17 added (conversations on a retired model move to the default, since Pi Durable fails their runs with `no_model`).

**Migration**

- Not one-way. `app.settings` gains an optional `modelCatalog` fingerprint, which an older build ignores. Conversations moved off a retired model keep the new model after a rollback.
