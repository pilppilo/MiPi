---
"mipi": minor
---

COD-273: Models and providers, slice 5. Settings has a Models & Providers section, and each bot's details let you set its model, thinking effort and context options.

**Added**

- **Settings → Models & Providers.** It only appears when the agent advertises `models.configure`.
  - Agent defaults: a default model picked from a list grouped by provider, and a thinking effort that offers only the levels that model supports (Off, Minimal, Low, Medium, High, Extra high, Max). It also shows the model's context window, max output, vision and effort.
  - Context and compaction: auto-compaction on or off, reserve tokens, keep-recent tokens and the background threshold, checked against the default model's context window. Both cards can go back to the built-in defaults.
  - Providers: built-in and custom providers, each with On/Off and where its key comes from (Vault key, Env key or Unconfigured). Each has a password field to save, replace or remove its key, a Test connection button, and a switch to turn it on or off. Custom providers can be edited and removed, and built-in ones reset. You can add a built-in provider or an OpenAI-, Anthropic- or Google-compatible endpoint.
  - Models: each provider's models with their limits, vision and effort badges. Insert a custom model (id, name, API, context window, max output, efforts, vision, optional prices), edit or remove your own, and change a catalog model's limits or reset them.
  - While the Vault is locked, the Providers card says so and why, Save key is off, and every provider offers Remove key. A locked Vault can't read any stored key, so no row can show that one is stored. Removing one is the locked-Vault recovery and does nothing where no key is stored.
- **Bot details.** A model picker grouped by provider. On an agent with `models.configure`, there is also a thinking-effort picker limited to that model's levels and collapsible Context options (use the agent's defaults or set the bot's own). Changing the model sends the effort along, clamped to what the new model takes. A button puts the bot back on the agent's model and effort.
- The session client gains `updateSettings`, `saveProvider`, `deleteProvider`, `saveModel` and `deleteModel`. Each resolves with the agent's answer, so the form that sent it shows any refusal. `configureConversation` now takes a model ref, a thinking level and compaction, and resolves too. Provider keys go only over HTTPS (`providerKeyApi`: PUT, bodyless DELETE, POST test) and never over the WebSocket.

**Changed**

- Tool and toolkit names in a bot's details and the New bot sheet use the agent's own labels from `options.list` when it sends them. A tool this client doesn't know also gets the agent's description as its summary.

**Pi Durable**

- No version change and no ledger change. The protocol re-exports `MODEL_THINKING_LEVELS`, `CompactionPolicy`, `ModelRef` and `ModelThinkingLevel` for the client.

**Migration**

- Nothing stored changes. Not one-way.
