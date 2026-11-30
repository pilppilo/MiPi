---
"mipi": patch
---

**Added**

- Settings → Models & Providers shows every provider's endpoint and how many models it offers, built-in ones included, not only custom ones.
- Add provider takes the API key in the same step. A built-in provider without a key of its own needs one before it turns on: the key is saved in the Vault first and taken back out if the turn-on is refused. A custom provider's key is optional and saved right after the provider. Keys still travel only over HTTPS, never on the session socket.

**Changed**

- A built-in provider that is off but already has a key (an env key in the lane, or one left in the Vault) is listed with the providers instead of hidden in the add form.
- A built-in provider that is off by default can't be turned on until it has a key, in the Vault or the lane's environment. The agent refuses `provider.save` without one, and Settings greys out Turn on to match. While the Vault is locked neither holds it back, since a stored key can't be read then. OpenCode Go and custom endpoints (some need no key) aren't held back.
- Remove provider is the button for any provider the owner added, built-in or custom. Reset is kept for a default-on provider (OpenCode Go) whose setting was changed.
- `options.list` provider choices carry `baseUrl` and, for default-on providers, `defaultOn: true`. Both are optional, so older agents and clients keep working.

**Fixed**

- Removing a built-in provider the owner added now also removes its Vault key, as removing a custom one already did. Resetting OpenCode Go keeps its key.

**Pi Durable**

- None. No ledger changes.

**Migration**

- None.
