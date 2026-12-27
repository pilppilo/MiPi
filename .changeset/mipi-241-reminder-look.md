---
"mipi": minor
---

MIPI-241: reminders take less room in the web chat, and MiPi adds no line when the bot already said what it did.

**Changed**

- **No line under an answer when the change worked**, on the web and on Telegram. A change that may not have gone through still gets one. This replaces MIPI-240's line under every answer.
- **With no answer, the web chat shows a small card:** what was changed, what may not have gone through or what failed, with the reminder's name and time. Telegram keeps its message.
- **A reminder's own message is one line** with a clock and the time. Click it, or press Enter on it, for the full instructions. One waiting in the queue looks the same.
- **A failure says what failed and why**, on the web and on Telegram: A request to Plane failed. Plane said: "action 'create' requires: workitem_id". A service's words are quoted, cut short and never become a link. This replaces MIPI-240's "Something your reminder tried didn't work".
- **The tool row names the service**, "Use Plane" instead of "Use a connected service". Open, each call says what it asked for ("workitem_comment: create"), whether it worked and what the service answered, without the tags meant for the model.
- **A change that may not have gone through is told once**, also when another change like it worked in the same run.
- **Details is on the card and on the warning line**: one short row for each kind of change, "Plane · workitem: update ×3 · done". The tool row above has every call with its whole answer.

**Pi Durable**

- None.

**Migration**

- Nothing to do. Stored failures get one optional field, which an older build ignores, and old chats get the new look. Not one-way.
- If the bot answers but leaves out a change that worked, no line says so. The web chat's tool rows still show it; Telegram doesn't.
