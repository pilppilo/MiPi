---
"mipi": patch
---

MIPI-219: the parts of the check on plug changes, not switched on yet. Nothing is blocked, asked or sent differently.

**Added**

- **The check on ordinary chat models.** It asks one model whether you asked for a change and whether its text belongs there. Only two noes block, so it works with any provider. Another try after a block in the same turn needs two yeses.
- **A yes to a block.** The very same call, made again after your next message, is asked one question only: did you say yes.
- **Where a target came from.** Code says whether a recipient, address or account stood in your words, in one of your own services, only in outside content, or nowhere.
- **Which plug changes are risky** is told from names in code, for every plug.
- **Your words travel.** A reminder's instruction counts as yours on its own turn, and work handed to another bot takes along the words it was handed over for, there and back.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None. Two new documents hold the words that came with bot work and the hashes of blocked calls. An older build ignores them.
