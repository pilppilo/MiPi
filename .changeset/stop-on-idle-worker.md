---
"mipi": patch
---

MIPI-183: Asking again to stop an idle bot or cobot no longer suggests archiving it.

**Changed**

- `stop_bot_run` and `stop_cobot_run`: when there is nothing to stop, the result says that this settles the request, also when the owner asks again, and not to archive the worker for it.
- `archive_bot` and `archive_cobot` say never to use them for a request to stop, even when the worker is idle.
- Only the wording holds this. What the code enforces is unchanged: archiving from chat never cancels work and refuses a busy bot or cobot.

**Fixed**

- On staging, a second "make Twig stop" after "there was nothing to stop" archived the idle cobot. No work was lost.

**Pi Durable**

- No version change (1.10.0) and no ledger change.

**Migration**

- Two tool descriptions change, which costs one prompt cache miss. No stored data changes. Not one-way.
