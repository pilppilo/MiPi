---
"mipi": minor
---

MIPI-236: when a reminder changes something through a plug, MiPi always tells you, whatever the bot says.

**Added**

- **A line of MiPi's own after a reminder's answer**, such as "Changed: Plane (workitem_comment: create)". It names the plug, the tool and its action, and nothing else that was sent. It comes on Telegram and in the web chat, also when the bot stays quiet, says nothing useful, or is stopped partway. The turn that starts when a plug sign-in finishes has it too.
- **"May have changed"** when a change was sent and nobody knows how it ended: a timeout, a server error, a redirect, a Stop or a restart. A request the service turned away gets no line, and neither does a read.
- An eval case for a reminder that does a job (`evals/proactive/plug-job.json`).

**Changed**

- The note on a reminder's message tells the bot to say what it changed, and never to stay quiet after a change.

**Fixed**

- A web reminder with a failed tool now sends its Web Push alert while you aren't looking, also when the bot answered that there was nothing to report. One that is stopped after a change, or after a failed tool, alerts too.

**Pi Durable**

- No version or ledger change. The web chat's line is an entry with only `data`, which Pi Durable appends at once and never shows the model.

**Migration**

- Nothing to do. A new document (`app.run-changes`) holds a change only until it is told. An older build ignores it, and shows the web chat's lines as raw data. Not one-way.
- Only plugs are covered. Memory, messages to other bots and plug setup get no line yet.
