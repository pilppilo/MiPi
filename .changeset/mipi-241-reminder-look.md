---
"mipi": minor
---

MIPI-241: reminders take less room in the web chat, and MiPi adds no line when the bot already said what it did.

**Changed**

- **No line under an answer when the change worked**, on the web and on Telegram. A change that may not have gone through still gets one. This replaces MIPI-240's line under every answer.
- **With no answer, the web chat shows a small card:** what was changed, what may not have gone through or that something didn't work, with the reminder's name and time. Telegram keeps its message.
- **A reminder's own message is one line** with a clock and the time. Click it, or press Enter on it, for the full instructions. One waiting in the queue looks the same.
- MIPI-240's Details is gone: the tool rows above the answer have the tools.

**Pi Durable**

- None.

**Migration**

- Nothing to do. Stored data keeps its shape, and old chats get the new look. Not one-way.
- If the bot answers but leaves out a change that worked, no line says so. The web chat's tool rows still show it; Telegram doesn't.
