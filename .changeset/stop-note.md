---
"mipi": minor
---

MIPI-196: after Stop, the model leaves the stopped request alone and still knows what it had written.

**Added**

- After the owner's Stop, the model reads a note that its reply was stopped and shouldn't be continued, answered or brought up unless the owner asks. It is placed before anything that runs next: a new message, one that was waiting, a reminder, or work from another bot. It shows only with the system entries.
- The model also gets back the text it had written before the Stop, as the chat still shows it, so "carry on" or "make the first paragraph shorter" can work. Not for work another bot handed over: that is cancelled for good.

**Changed**

- When the owner's Stop ends one reply that answered both another bot's work and somebody's message, the note to the bot says that the message was stopped too.
- A Stop no longer aborts a run that started after the one it was meant for had ended by itself.
- A Stop pressed while MiPi is paused finishes at once when no message waits.
- The system entry a Stop leaves says "Ready again after a stop", since it is also there when nothing was queued.

**Fixed**

- After a Stop, the model could go back to the stopped request, beside the next message or instead of it.
- A message that cut a reply short could miss the instruction to go on from there, when a note of MiPi's own was placed just before it. The note got that instruction instead.

**Pi Durable**

- No version change. Ledger: L28 added (the text a Stop cut off comes back as an edit), L19 and L27 updated.

**Migration**

- Nothing to do. Not one-way: a Stop's record gains two optional fields that an older build ignores, and an older build reads the notes and edits as they are.
