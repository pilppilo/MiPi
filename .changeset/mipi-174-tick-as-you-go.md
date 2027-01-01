---
"mipi": patch
---

MIPI-174: A plan now moves while the work is done, instead of going from nothing to finished at the end.

**Changed**

- Bots put the steps of a plan in the order they work: what they look up at the same time is one step, not one for each thing. Before, every step finished at the same moment.
- `pnpm eval:plans` checks that a plan moved partway, and `--only` takes several cases.

**Fixed**

- A bot no longer sums up a job you called off when part of it was already done.

**Pi Durable**

- No version change, and no ledger change.

**Migration**

- The system prompt changes, so each chat's first message after the update is read uncached once. No stored data changes.
