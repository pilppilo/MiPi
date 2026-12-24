---
"mipi": minor
---

MIPI-157 PR 5a-2: MiPi reads your message within seconds, also while it thinks or writes.

**Changed**

- A message sent while MiPi or a bot is thinking or writing no longer waits for the whole answer. The model stops there, reads it and goes on in the same turn. An answer that goes to Telegram, the relay or another bot stops only while the model thinks: once its text has begun it is finished first. A tool that is running still finishes first, and nothing is cancelled by the message itself.
- What was cut off stays in the chat as it was written.
- A second web message sent right after the first is read the same way, also before the page has shown that MiPi started.

**Fixed**

- The first piece of an answer or thought no longer shows twice while it streams, for a provider with a key.
- A bot that stops a cobot's work is no longer told about a tool from later work, when the work it meant had just finished by itself.

**Pi Durable**

- No version change (1.10.0). Ledger: L27 added, a response is cut short with a made-up tool call.

**Migration**

- Nothing new is stored but ordinary entries. Not one-way: an older build opens them, but it sends the made-up call to the provider with the rest of the chat, and some providers (Gemini) may refuse that until the chat is reset or compacted. The system prompt changes once, so each chat's first turn after the update misses the prompt cache.
