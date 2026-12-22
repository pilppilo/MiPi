---
"mipi": patch
---

MIPI-182: A vague "stop" no longer turns into "stop everything" without asking.

**Changed**

- `stop_cobot_run` and `stop_bot_run`: when a call that didn't ask for `all` is refused with the list (none named, one of several named, or one that is answered together with others), `all` is refused for that worker until the caller's chat gets a new message. A Redirect refused because its work is answered together with others counts too. After the owner's answer, `all` works on the first call.
- The refusals say to wait for the owner's answer. The one for work answered together lists everything `all` would cancel.
- Unchanged: "stop everything" (`all` from the first call) is refused once with the list, then stops everything. Stopping one by its ID after the list still works in the same turn.

**Fixed**

- "Make Porter stop" with two assignments could still cancel both: the first call was refused with the list, and the bot then called again with `all`.

**Pi Durable**

- No version change (1.10.0) and no ledger change.

**Migration**

- New optional field `noAllIn` in `app.worker-control`. An older build ignores it. Not one-way.
