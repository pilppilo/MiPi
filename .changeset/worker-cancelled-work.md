---
"mipi": patch
---

MIPI-157 PR 3b: A worker leaves cancelled work alone, and stopping everything needs the list first.

**Changed**

- `stop_cobot_run` and `stop_bot_run` refuse `all` when the worker has several assignments from the caller, until the caller was given the list of them in an earlier answer. The refusal gives that list and says when to ask the owner. Work added since the list means a new list; work that ended since then doesn't. A list counts for an hour, and not after the caller's chat was reset or compacted past it. With one assignment, `all` stops it at once, as before.

**Fixed**

- After a Stop or Redirect of running work, the worker could still answer the cancelled request in its next run, because nothing in its chat said it was cancelled. A note naming the cancelled work now follows it, before anything else the worker runs, also after a restart. The web app shows the note only with the system entries.
- "Stop Walker" with two assignments could cancel both without asking, when the model set `all` by itself.

**Pi Durable**

- No version change (1.10.0). Ledger: L19 now also describes the note, a queued write placed before any waiting input. No new entry.

**Migration**

- New optional field `listed` in `app.worker-control`, and a new entry kind `app.work-cancelled`. An older build ignores the field and shows the note as a message. Not one-way.
