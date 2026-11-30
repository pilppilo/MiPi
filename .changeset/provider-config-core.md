---
"mipi": minor
---

MIPI-93: provider config core. Unkeyed providers list no models, any provider can be deleted, and each built-in provider offers only the models chosen for it.

> [!WARNING]
> **One-way:** provider settings gain `chosenModels`, `baseUrl` and `removed` on built-in providers. An older build refuses those fields and reads the provider settings as empty. A save made from it would then overwrite them.

**Added**

- **Chosen models.** A built-in provider's setting carries `chosenModels`, and only those catalog models (plus the owner's custom models) are offered. A provider on by default with no list (OpenCode Go on a fresh install) keeps its whole live-narrowed catalog. A `provider.save` that leaves `chosenModels` out keeps the list saved before, so turning a row off and on keeps the choice.
- **Built-in endpoint override.** `baseUrl` on a built-in provider moves the endpoint its catalog models share, and each API keeps its own path (whole path segments only). Chat, the owner's custom models on that provider, Test connection, saved discovery and pi-ai's model refresh all call the override. It gets a custom provider's checks (https, no local or own host, no query). Setting or changing it drops the provider's Vault key, OpenCode Go's on a fresh install too; re-adding a removed provider keeps a key saved just before. A moved built-in answers only with a Vault key saved for that endpoint: the lane's env keys belong to the vendor's shipped endpoint, so they never reach the override (chat, Test connection, discovery), don't let it be turned on, and don't show as its key. While OpenCode Go's endpoint is moved, its live model list is read from the override, and its usage meter (always opencode.ai's) never gets the Vault key.
- **Connection status.** Each provider in `options.providers`, `options.builtinProviders` and `options.disabledCustomProviders` reports `connection`: `connected`, `no_key` (a pi-ai provider with no key), `unchecked`, or `error` with MiPi's own reason. It comes from the live model list, Test connection and discovery, is kept in memory only, and is cleared when the provider's key or endpoint changes or the provider is deleted.
- **Live model discovery.** `POST /api/vault/providers/discover` reads a saved provider's `/models` list with its own key, or a draft's from the add or edit form with the key typed there. That key is used once and never kept. It parses OpenAI-, Anthropic- and Google-shaped lists and fills in pi-ai's facts for catalog models (`inCatalog: true`). Owner auth, same origin, JSON only, a bounded body, a 4 MiB answer cap, and no redirects (`fetchNoRedirect`). A draft's endpoint and headers get the checks a save does. A built-in draft with no key typed, on its shipped endpoint, uses the lane's env key for that vendor; a moved endpoint never gets it. A saved custom provider needs no key. A saved built-in with no key answers 400 ("no usable credential") and isn't recorded as a failed connection. A built-in with nothing chosen yet still gets its own list request (Anthropic's and Google's headers, OpenCode Go's endpoint). Every failure is in MiPi's own words, never the provider's answer or the key.

**Changed**

- **No models from unkeyed providers.** A pi-ai provider with no Vault key and no binding (or with the Vault locked) lists no models, and picking one says it has no usable key. Before, turning on OpenRouter without a key put all of its catalog models in every picker. Custom endpoints still list their models without a key.
- **Delete any provider.** `provider.delete` takes any provider, built-in or custom, with every custom model and override on it, and its Vault key. OpenCode Go is kept as `removed: true`, off with nothing chosen, until added again. Deleting the provider that holds the default model is still refused.
- Removing a chosen catalog model (`model.delete`) takes it off the provider's list, with any override.
- Settings shows **Remove provider** for OpenCode Go too when the agent reports connections. Reset stays for older agents. A removed built-in provider leaves the list (even with an env key in the lane) and is offered by the add form again.
- A row's **Turn on/off** keeps the provider's chosen models and endpoint override, and so its key.
- `readCapped` moved to `src/lib/read-capped.ts`. `outbound.ts` re-exports it.

**Pi Durable**

- No version change. Ledger: L16 updated for chosen-model filtering and built-in endpoint overrides on copied pi-ai provider objects (the copy's own `baseUrl` moves too).

**Migration**

- Settings an older build saved are upgraded when read. A built-in provider (other than OpenCode Go) turned on before chosen lists existed gets a list holding only the default model, if that model is on it. So an OpenRouter turned on earlier stops putting all of its catalog models in the pickers, and the default model stays. The upgraded form is stored with the next provider change. The document stays at version 1, and the fixture databases pass.
