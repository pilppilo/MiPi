---
"mipi": minor
---

MIPI-122: Vault reads count untrusted content still in the chat, not just in this run.

**Changed**

- Under **Allow reads without asking** and **Ask on first use**, a read now asks whenever the chat can still see untrusted content: a web page, a secret's response or a history search, read in this turn or an earlier one, until a fresh chat (`/new`). Compaction and a handoff reset don't clear it. Before, a page read in one turn was forgotten on the owner's next message, so a remembered site or an auto secret read without asking while the page was still in context (MIPI-120 review, F2). Since a secret's response is itself untrusted, only the first such read in a chat goes without asking.
- The Vault's ask uses `contextTouched` with the asking call left out (`exceptCallId`). The untrusted mark is kept from before the answer that holds the asking call, so its result is read by the next check.
- The secret and login cards say the chat read outside content and the bot can still see it until a fresh chat. A login card that shows that warning still approves no read.

**Pi Durable**

- No version change. No ledger change.

**Migration**

- None. No stored data changes, and it is not one-way.
