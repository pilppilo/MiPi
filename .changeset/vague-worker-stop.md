---
"mipi": patch
---

MIPI-182: A vague "stop" no longer cancels a worker's assignments one by one.

**Changed**

- `list_cobots` and `list_bots` show every assignment the caller has open on a worker, running (marked active) or queued, with its text. They no longer show IDs of work someone else gave it.
- `stop_cobot_run` and `stop_bot_run` refuse the first stop by ID when the worker has several open assignments from the caller, and give the list with when to ask the owner. Asking again in a later answer stops it, unless work was added since: that means a new list. The list tools don't count as that list. A Redirect is unchanged.
- After a stop, a second one of the same worker, by ID or `all`, is refused until the caller's chat gets a new message. "Stop everything" is still one stop.

**Fixed**

- "Stop Porter" with two assignments could cancel both without asking: the lists showed only the running one, and the bot then stopped each by its ID.

**Pi Durable**

- No version change (1.10.0) and no ledger change.

**Migration**

- New optional field `stoppedIn` in `app.worker-control`. An older build ignores it. Not one-way.
