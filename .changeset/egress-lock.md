---
"mipi": minor
---

MIPI-119 (part 1 of 2): the egress lock. A chat that read data through a vault secret or login can't send it somewhere else without asking.

**Added**

- **Private-data origins.** When `secret_get` or `secret_request` returns a response (saved secrets, saved logins, logins entered on a card), the chat records the request's host and the final host after redirects (`app.private-origins`, `src/agent/egress-lock.ts`). Refused, denied and failed calls record nothing. The set lasts across turns, compaction and handoff resets, until a plain reset (`/new`).
- **`web_fetch` asks while the set holds any host,** the same host too. The card names the page (host and path, and whether it has a query) and the hosts the chat holds data from. An address that can't be fetched is refused before any card. Once approved, every redirect hop must stay on the approved host. A chat with no such data fetches without asking, as before.
- **The set travels with the data.** `message_bot` gives the target bot the sender's hosts. A bot's answer brings back its chat's hosts, and whether it could still see untrusted content: the receiving chat then counts that answer like a page it read. `search_history` takes on the hosts of each chat it matched. A fork starts with its parent's set.

**Changed**

- A vault read on a host other than the ones the chat holds data from asks, whatever the secret's access (`auto`, an approved site under first-use, or a login card's first read), and such an approval doesn't remember the site.
- `schedule`, `message_bot` and `forget` ask while the chat holds private data, even when nothing in its own context is untrusted, and the card names the hosts. In a turn with a relay or bot message they are refused outright.
- `web_fetch`'s description tells the model a fetch asks once the chat has read a secret's response.

**Pi Durable**

- No version change. Ledger: L8 notes that the untrusted mark finds a tainted bot reply's entry from its submission (`submissionByRequest`), until entries carry their request id.

**Migration**

- None. New documents and optional fields only (`app.private-origins`, `app.untrusted-mark` gains `taintRequests` and `taintEntries`, `app.bot-replies` entries gain `tainted` and `privateOrigins`). An older build ignores them. Not one-way.
