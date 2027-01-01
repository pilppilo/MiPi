---
"mipi": minor
---

MIPI-240 and MIPI-241: reminders take less room in the web chat, and MiPi says what they changed, or what failed, in plain words and only once.

**Changed**

- **No line under a reminder's answer when its changes worked**, on the web and on Telegram: the bot says what it did. It replaces "Changed: Plane (workitem_comment: create)".
- **A change that may not have gone through gets one plain line**, once: "A change in Plane may not have gone through. Check it there." It replaces "May have changed". A change that the service refused gets no such line.
- **With no answer, the web chat shows a small card:** what was changed, what may not have gone through or what failed, with the reminder's name and time. Telegram gets a message: Your reminder "Tidy the board" made 1 change in Plane.
- **Details, on the card and on the line,** opens one short row for each kind of change: "Plane · workitem: update ×3 · done".
- **A failure says what failed and why:** A request to Plane failed. Plane said: "action 'create' requires: workitem_id". A service's words are quoted, cut short and never become a link. A bot that asked another bot for work still gets the tool's name and its reply.
- **A reminder's own message is one line** with a clock and the time. Click it, or press Enter on it, for the full instructions. One waiting in the queue looks the same.
- **The tool row names the service**, "Use Plane" instead of "Use a connected service". Open, each call says what it asked for, whether it worked and what the service answered, without the tags meant for the model.
- MiPi's messages say "Your reminder" instead of "The reminder".
- The note on a reminder's message tells the bot to say what it did in plain words, and never to write a "Changed:" line or a tool's name.

**Fixed**

- The web chat shows what failed in a reminder, instead of the bot's raw "NO_SEND".

**Pi Durable**

- None.

**Migration**

- Nothing to do. Stored failures get two optional fields, and a plug call's result gets a detail with the service's name and, when nobody saw how it ended, one that says so. An older build ignores them. Old chats get the new look. Not one-way.
- If the bot answers but leaves out a change that worked, no line says so. The web chat's tool row still shows it; Telegram doesn't.
- A service that does half of a job and then answers with an error brings no "may not have gone through" line, only the failure. When your own message shares the run, only the chat shows it.
