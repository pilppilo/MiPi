---
"mipi": minor
---

MIPI-142: Plugs from chat. MiPi and purpose bots add MCP servers as plugs, start their OAuth sign-in, and know plugs exist.

**Added**

- `plug_add`: a bot adds a remote MCP server as a plug, after the owner approves on a card. A public plug and one that signs in with a Vault header secret (named by the bot, never its value) are added and their tools listed. An OAuth plug is added and its sign-in started in the same approval, with a link for the bot to send. Every new tool starts on Ask first. Everything is checked before the card (the address, the name, the secret, the header that carries it, MiPi's own address, the egress lock, the card's size) and again after it.
- `plug_connect`: a bot starts an OAuth plug's sign-in again, after the owner approves, and gets the link.
- The OAuth return wakes the chat that started the sign-in, web or Telegram: its tools on a first connect (fenced, and the chat then holds private data from the plug's host), a note on a reconnect (the tools it had stay), or why it didn't finish, in MiPi's own words. The wake is automated (`plug:` request ids) and gated like a reminder: paused or over a cap, a Telegram chat gets the plain words without the model.
- A static plugs prompt section, wherever `plug_list` is offered: what plugs are, and that a bot can add and sign in to them. It names no plug, address or time, so the prompt prefix stays cached.
- Profiles: `plug_add` and `plug_connect` on `main` and on `default` for purpose bots (`botTools`); never cobots, side chats, `empty` or `pidu`. Both are untrusted tools.

**Changed**

- Core: `AgentSettings.ownOrigin`, the web address the owner last reached MiPi on from a browser (an `https` one is never replaced by `http`). Recorded with the hostnames on WebSocket and extension route requests.
- Core: extension routes get the agent's `connectors` and `armAlarm`, so a route can admit an input to a conversation.
- Core: a proactive input may carry a `label`, which notices use instead of "The reminder …"; a labelled input's answer doesn't join the reminders' recent sends.
- Plugs: adding a plug, keeping its first tools and starting its sign-in are one shared module (`ops.ts`) for the routes and the chat tools.
- `docs/plugs.md`: Add a plug from chat.

**Fixed**

- Review of #137: back from the card, `plug_add` and `plug_connect` read the owner's answer first, so a "no" or an expired card says so even if something changed while it waited. Only an approval checks everything again.
- `plug_add` now refuses before the card at the plug limit, for a Vault secret that doesn't allow `POST` or can't go to the plug's address, for an empty `bots`, and when MiPi names a bot that the secret doesn't serve. A plug's bots default to the asking bot's own id.
- A first connect's wake only reports tools that were kept (a list held for review is reported as such), and says when tools were left out or the service had more.
- Diagnostics log a labelled wake as "A wake" (`origin: "wake"`), not as a reminder. The `plug_add` card names a secret given by id by its name and header.

**Pi Durable**

- No version change. No ledger change.

**Migration**

- `AgentSettings` gains `ownOrigin`, a pending OAuth sign-in may hold `wake`, and a proactive input may hold `label`. All optional; an older build ignores them. Not one-way.
