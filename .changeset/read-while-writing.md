---
"mipi": minor
---

MIPI-157 PR 5a-2: MiPi reads your message within seconds, also while it thinks or writes.

**Changed**

- A message sent while MiPi or a bot is thinking or writing no longer waits for the whole answer. The model stops there, reads it and goes on in the same turn, on the web and on Telegram. The same goes for a bot that corrects or narrows work it gave a cobot or another bot. A tool that is running still finishes first, and nothing is cancelled by the message itself.
- Everyone who waits for that turn still gets one whole answer: a parent bot, Telegram, the relay, a reminder. What was cut off stays in the chat as it was written.
- A second web message sent right after the first is read the same way, also before the page has shown that MiPi started.
- The playbook for bots with tools says to give the whole answer again after a cut, since a parent or Telegram never saw the first part.

**Fixed**

- The first piece of an answer or thought no longer shows twice while it streams, for a provider with a key.
- A bot that stops a cobot's work is no longer told about a tool from later work, when the work it meant had just finished by itself.

**Pi Durable**

- No version change (1.10.0). Ledger: L27 added, a response is cut short with a made-up tool call.

**Migration**

- Nothing new is stored but ordinary entries. Not one-way: an older build opens them, but it sends the made-up call to the provider with the rest of the chat, and some providers (Gemini) may refuse that until the chat is reset or compacted. The system prompt changes once, so each chat's first turn after the update misses the prompt cache.
