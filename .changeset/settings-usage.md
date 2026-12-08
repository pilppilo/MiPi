---
"mipi": minor
---

MIPI-82: usage lives in Settings → Usage, and the chat shows only what holds MiPi.

**Added**

- Settings → Usage, between Vault and Diagnostics, on agents with the `usage` capability: each provider's live windows with their resets, today's estimated spend against the daily cap, scheduled rounds and holds, and all-time usage for the lane by provider and model (tokens, reasoning when reported, cache hit rate, estimated cost), and by tool when any reported some.
- The sidebar says when MiPi is paused, over its daily spend cap or held by a provider's limit, from the session snapshot's `holds`, whether or not the agent has `usage`. It clears on a disconnect.

**Changed**

- The web app reads usage only while Settings → Usage is open: when it opens, when the connection comes back, and on Refresh. It no longer reads on connect, on activity, after a message, on a run failure or when the tab comes back into view, so an open tab asks providers nothing. A failed read keeps the last figures and shows its reason there.
- The sidebar's spend line and the bot panel's token, cache and cost figures are gone. An agent without effort settings still shows the bot's thinking effort as text.

**Pi Durable**

- None.

**Migration**

- None. Web client only; nothing stored and nothing on the wire changes.
