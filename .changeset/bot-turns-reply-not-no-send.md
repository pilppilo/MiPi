---
"mipi": patch
---

MIPI-95: a bot asked to do something always answers, including when it's blocked, instead of going quiet with NO_SEND.

**Fixed**

- **Bot turns no longer swallow blockers.** The core preamble said a bot-only turn with "nothing useful to report" may reply NO_SEND, and the default model read that broadly: a bot asked to connect a server it had no address for stayed silent, and the weekly evals saw a finding dropped because it was already in the asking bot's message. Now a bot asked to do a task, answer a question or report a finding always replies visibly, saying what it did or found or what stopped it: a missing URL, account or credential, a source it couldn't read, or a need for the owner's input. NO_SEND is only for a bot asking for a report just in some case (a check or monitoring) when that case doesn't hold, judged from the facts in its message or the bot's own check.

**Changed**

- The plugs section tells MiPi to connect a plug for another bot itself, with `plug_add` and that bot in `bots`, instead of sending the setup to the bot with `message_bot`.
- New proactive eval `bot-blocked`: a delegated task missing an endpoint must get a visible reply naming what is missing.
- The `bot-quiet` eval states its whole pickup list, so a quiet answer no longer depends on the model assuming the two items named are all there is.
- The preamble and the plugs section are still static, but their text changed, so the first turn of each conversation after this deploy misses the prompt cache once.

**Pi Durable**

- None.

**Migration**

- None.
