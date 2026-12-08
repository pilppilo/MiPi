---
"mipi": minor
---

MIPI-119 (part 2 of 2): a login card can name the paths the bot may read for the task.

**Added**

- **Read paths on a login card.** `vault_request_login` takes an optional `paths` list: up to 8 paths such as `/inbox` or `/messages/*` (a trailing `/*` covers everything under it, on whole path segments). A query, a fragment, a `*` anywhere else, `//` or the whole site is refused before the owner is asked. The card lists them under **Allowed read paths**.
- On an unwarned card, signing in lets the bot read those paths (`GET` and `HEAD`) for this task without asking again, until it reads anything else. A read outside the paths asks, every change asks, and a redirect that leaves the paths is refused. A card with no paths keeps today's first-read approval.

**Changed**

- The paths belong to the task only. They are kept with the card's grant and a temporary login, and never written to a saved login's policy.
- The untrusted-run check behind a card's grant skips the grant's own in-scope reads, so a bot can read several approved paths in a row. Anything else it reads still ends the cover.

**Fixed**

- Under the egress lock, an approved `web_fetch` now keeps every redirect on the approved origin (scheme, host and port), not just the host, so a hop to plain `http` or another port on the same site is refused.
- A secret card for a read on another site than the ones the chat holds private data from names those sites, and no longer promises that approving lets later reads go unasked (it remembers nothing there).

**Pi Durable**

- No version change and no ledger change.

**Migration**

- `app_vault_ephemeral` gains a `read_paths` column, added on open when it is missing. The table holds task-only rows and is never exported, and an older build ignores the column. Not one-way.
