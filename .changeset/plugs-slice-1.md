---
"mipi": minor
---

MIPI-139 (slice 1): Plugs, an optional extension that lets bots call tools on remote MCP servers, public or signed in with a Vault secret.

**Added**

- Settings → Plugs: add a service's MCP address (HTTPS only, never MiPi's own host), sign in with nothing or a Vault header secret plus non-secret headers, choose the bots that may use it, and get or refresh its tools. Shown only while the agent advertises the `plugs` capability.
- Three bot-scoped tools: `plug_list`, `plug_schema` and `plug_call`, on the `default` profile for bots and cobots (never side chats) and on `main`. All three are untrusted: a server writes its tools' descriptions and schemas as well as their results, so what a plug says is fenced and a chat that read it can't write memory unasked.
- `plug_call` asks the owner on one card (plug, tool, arguments) unless the owner's settings allow it on a clean owner turn. A public plug's call asks too while the chat holds private data from another host. A signed-in call goes through the Vault: the secret's policy, the ask, the scrubbing, and the audit (`plug_call:<plug>/<tool>`); its answer locks the chat to the plug's host (MIPI-119). A denial is audited. Arguments are checked against the tool's schema before anything is sent, and a call too long to show on a card is refused.
- An MCP client over Streamable HTTP: JSON or server-sent event answers, sessions kept in memory and started again when the server forgets one, protocol versions 2025-11-25, 2025-06-18 and 2025-03-26, no client capabilities, no streams kept open. The older HTTP+SSE transport is refused with a clear message.
- `/api/plugs` routes through the extension routes connector (MIPI-140).
- `docs/plugs.md`.

**Changed**

- The Vault can let a change go without the owner's card (`SecretCall.allowlisted`), when the calling extension's own allow rules cover it, it is a `POST`, the turn is clean, and the secret isn't "Always ask". Every other check still runs, and the call is audited under the caller's tool name. Before, every change asked.
- `Vault.fetchAsOwner`: the owner's own use of a header secret from Settings (a plug's refresh), with every check but the ask, audited with no conversation as `settings:<action>`. Site logins and temporary logins are refused there.
- `docs/vault.md` and the README say when a change goes without asking.

**Pi Durable**

- No version change. The schema seam re-exports `unknown` (for `plug_call`'s arguments); the contract test uses it. No ledger change.

**Migration**

- Two new documents, `app.plugs` and `app.plug-tools`, both in exports. Nothing else is stored differently. Rolling back works: an older build has no Plugs extension and never reads them. Not one-way.
