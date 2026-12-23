---
"mipi": patch
---

MIPI-184: "Stop" goes by what the owner means. The rules around the word are gone.

**Changed**

- `stop_cobot_run` and `stop_bot_run` do what they are asked on the first call: one assignment by its ID, or everything with `all`, also several times in one turn. With several assignments and none named, they give the list and the bot picks the one the owner means, in the same turn. It asks the owner only when it can't tell.
- This replaces what MIPI-157 PR 3b and MIPI-182 say about stops: no first refusal with a list, no second stop held back, no waiting for a new message before `all`.
- When a bot answers several tasks in one run, stopping one of them now says how to drop just that one: tell the bot to leave it and finish the rest. Before, the only way offered was to stop everything.
- Unchanged: `list_cobots` and `list_bots` show queued work too.

**Pi Durable**

- No version change (1.10.0) and no ledger change.

**Migration**

- `listed`, `stoppedIn` and `noAllIn` in `app.worker-control` are no longer written or read. A stored value stays and does nothing. Not one-way.
