---
"mipi": patch
---

MIPI-145: `web_search`, an optional extension that searches the web through free backends, with failover between them.

**Added**

- **`web_search`** (`src/extensions/optional/web-search/`, one line in `optional.ts`). One query and an optional count (default 5, at most 10) give a short ranked list of title, address and snippet, fenced as `<search_results>` data the results can't close. Snippets are clipped to 500 characters and the list to 12,000; the model reads a page in full with `web_fetch`. Offered on the everyday tools (`default`, `main`, `pidu`), so MiPi, purpose bots, cobots and side chats have it; never on `empty`.
- **Backends**, each turned on by its own binding: Exa (`EXA_API_KEY`, `lite` search with highlights), Tavily (`TAVILY_API_KEY`, `basic` depth), TinyFish TinySearch (`TINYFISH_API_KEY`) and a self-hosted SearXNG (`SEARXNG_URL`, optional `SEARXNG_API_KEY`). Unset, blank and `off` are unset. Tried in that order, or as `WEB_SEARCH_PROVIDERS` lists them (a subset works; unknown names are ignored with a warning).
- **Failover.** A quota (402), rate limit (429), refused key (401, 403), outage (5xx), network error, 10-second timeout, redirect or unreadable answer moves on to the next backend, and logs `web_search.fallback` in Diagnostics (source `ext:web-search`, provider, failure kind and status only). When every backend fails, the tool names each one and why. With none set, it refuses with the bindings to set, before any approval card; when `WEB_SEARCH_PROVIDERS` leaves out every configured backend, it says so. On a locked chat the owner's answer comes first: a denial or expiry stands even if a deploy removed the keys meanwhile, and the settings are read again before an approved search runs.
- **Safety.** Every request goes through `fetchNoRedirect`, so a key is never sent on to another host, with a capped body. `SEARXNG_URL` must be a public https host name: no IP, local name, credentials or MiPi's own address; it is always sent to `…/search` with no trailing slash, so a proxy's slash redirect can't refuse it. No key or upstream body reaches the model, the owner or the log. The tool is untrusted, so a turn that searched gates `remember` and the other untrusted-content tools as after `web_fetch`. It follows the egress lock (MIPI-119): once a chat holds data read with a vault secret or site login, every search asks the owner on a card that shows the query.
- A static prompt section, shown only where `web_search` is offered, says when to search and to treat results as data. It names no backend.
- `docs/web-search.md`: backends, failover, setup (where to add each secret and variable on GitHub) and privacy.

**Changed**

- `Connectors` carries the lane's bindings (`readEnv`), so a tool in an optional extension can read its own settings without core naming it.
- The deploy writes `EXA_API_KEY`, `TAVILY_API_KEY`, `TINYFISH_API_KEY` and `SEARXNG_API_KEY` on every deploy, an unset one as `off`, so removing a secret turns its backend off. `SEARXNG_URL` and `WEB_SEARCH_PROVIDERS` ride as variables when set.
- New tool and section: every conversation on the everyday tools misses the prompt cache once after this deploy.

**Pi Durable**

- None. No ledger change.

**Migration**

- None. With no search binding set, nothing changes except that the tool is offered and refuses with setup guidance.
