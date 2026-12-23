---
"mipi": patch
---

MIPI-186: ledger cleanup after the Pi Durable 1.11.0 upgrade.

**Added:** Nothing.

**Changed:** Nothing you can see.

**Fixed:** The web chat goes on loading messages missed in between when a later update widens the stretch that is missing. No such case is known today; it relied on how Pi Durable 1.10.0 split it.

**Pi Durable:** No version change (1.11.0). Ledger: L6 closed, pi-ai already asks for the 1-hour cache on OpenCode Go's Anthropic-format models. L23 updated, MiPi takes Pi's image limits instead of a copy of them.

**Migration:** None. Not one-way.
