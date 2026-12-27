---
"mipi": minor
---

MIPI-240: MiPi says what a reminder changed in plain words, once, with no tool names.

**Changed**

- **The line under a reminder's answer is short and plain**, such as "1 change made in Plane". When nobody knows how a change ended: "A change in Plane may not have gone through. Check it there." It replaces "Changed: Plane (workitem_comment: create)" and "May have changed". With no answer to go under, it names the reminder: Your reminder "Tidy the board" made 1 change in Plane.
- **In the web chat the line is small, and Details opens the tools it used** right under it. Telegram gets no tool names.
- **A change that the service refused gets no line.** The chat still shows the failed call, and one that was never put right still brings a notice.
- **The failed-tool notice is plain too:** Something your reminder "Tidy the board" tried didn't work. The chat has the details. A change that may not have gone through is told once, not as a failed tool as well. A bot that asked another bot for work still gets the tool's name and its reply.
- MiPi's messages say "Your reminder" instead of "The reminder".
- The note on a reminder's message tells the bot never to write a "Changed:" line or a tool's name of its own.

**Fixed**

- The web chat shows that something a reminder tried didn't work, instead of the bot's raw "NO_SEND".

**Pi Durable**

- None.

**Migration**

- Nothing to do. Stored data keeps its shape, and lines already in a chat show in the new words. Not one-way.
- A service that does half of a job and then answers with an error brings no "may not have gone through" line, only the failed-tool notice. When your own message shares the run, only the chat shows it.
