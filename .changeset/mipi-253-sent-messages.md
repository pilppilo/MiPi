---
"mipi": minor
---

MIPI-253, second part: the messages a bot sends to another bot show in its own chat.

**Changed**

- **"MiPi to cloudy"**: when a bot messages another bot, or gives a new cobot its first task, its chat shows the message itself where it only said "Message bots". It has the sending bot's color, formatted text, **Show more** when it is long, and Copy. Click the other bot's name to open its chat.
- **In the order it happened.** Messages and other tools of one turn stand in the order the bot used them.
- **Only messages that were sent.** One that was refused, held or failed stays a tool step, as before. So does a redirect made while MiPi is paused, since its new work can still be dropped.
- **Show system entries** still shows the raw call and its result.

**Pi Durable**

- None.

**Migration**

- Nothing to do. A sent message's tool result gets an optional detail that says where it went, which an older build ignores. Not one-way.
- Messages sent before this stay tool steps.
- What the bots read doesn't change. Search finds such a message in the other bot's chat, not here.
