---
"mipi": minor
---

MIPI-239: MiPi sees a plug call that failed without being marked as failed, and no longer reports a failure that the bot put right.

**Changed**

- **A reminder's failed tool is reported only if it stayed failed.** When a later call did the same thing right, there is no failed-tool notice and no alert, and a quiet check stays quiet, on Telegram and in the web chat. A call counts as the same thing when it uses the same tool, keeps some of what was given, and nothing given in both has a different value. So adding a missing argument fixes a failure, and reading another item doesn't. This holds for every tool, and for work one bot does for another.

**Fixed**

- A plug's answer that is only text starting with "Error:" counts as failed, also when the service doesn't mark it, as Plane's doesn't. The change line says "May have changed" instead of "Changed", the chat shows the call as failed, and a reminder that couldn't read something no longer stays quiet about it.

**Pi Durable**

- None.

**Migration**

- Nothing to do. Stored failures get two optional fields that say where the call is in the transcript. An older build ignores them. Not one-way.
- A corrected wrong value is still reported: MiPi can't tell it from another item. A failure worded another way, and not marked, still counts as done.
