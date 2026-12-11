---
"mipi": patch
---

MIPI-139: a plug's approval card says why it asks, and the Plugs list says Allowed only when no tool asks.

**Fixed**

- A `plug_call` card's summary now names the gate that raised it: the tool is set to Ask first, the chat holds private data from another host (the egress lock, MIPI-119, which asks for allowed tools too until the context is reset or a new chat starts), or the plug's Vault item asks before every use. Before, an allowed tool's card looked like an Ask-first one, so changing the plug's setting looked like it did nothing.
- `plug_list` says when the chat holds private data, so the bot can tell the owner that its allowed tools will still ask. The refusal on a turn the owner didn't start says the same.
- Settings → Plugs: a plug's row said Allowed whenever its default was Allow, even when some of its tools were set to Ask first (one by one, or by a refresh review). It now says "Allowed · N ask first", "Ask first · N allowed" or "Ask first", and Allowed only when no tool asks.

**Changed**

- Nothing about when a plug call asks: the egress lock and every setting work as before.

**Pi Durable**

- No version change (1.8.0). No ledger change.

**Migration**

- Nothing stored differently. Rolling back works.
