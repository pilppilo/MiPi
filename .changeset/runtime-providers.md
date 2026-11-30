---
"mipi": patch
---

**Added**

- Provider and model settings (COD-270): turn pi-ai's built-in providers (OpenCode Go, Anthropic, OpenAI, Google, OpenRouter, DeepSeek, xAI, Groq) on or off, add custom OpenAI-, Anthropic- or Google-compatible providers, insert custom models with their own context window, output limit, thinking levels, input and prices, and override a catalog model's limits. Changes apply at once, with no restart, to conversations, the pickers and compaction reserves.
- WebSocket commands `provider.save`, `provider.delete`, `model.save` and `model.delete`. Options now carry `providerConfig` and `builtinProviders`, and a model choice can have `source: "custom"`.

**Changed**

- The model list keys models by provider and model id across every provider that's turned on. A provider that a setting turns off is dropped from the pickers without reading its live list, and picking a model on a provider with no live list no longer waits on another provider's list.
- A live model list that can't be read now leaves out only its own provider, which keeps the owner's custom models. Every other provider stays in the pickers, and `modelsError` gives the reason. Before, one failed list emptied the whole picker.
- Resetting the default model to the lane's model is refused when that model's provider is turned off.

**Pi Durable**

- Ledger: L16 added. Runtime providers copy pi-ai's provider objects to add custom models and overrides to a built-in provider.

**Migration**

- None. The settings are non-secret and start empty. A custom provider is called without a key until the vault keeps provider keys (slice 3), and a built-in provider reads its key from the Worker's bindings, for example `ANTHROPIC_API_KEY`. Custom base URLs must be HTTPS public host names, and header maps refuse authentication headers. A custom model on a built-in provider must use an API that provider streams.
