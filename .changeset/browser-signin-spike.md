---
"mipi": patch
---

MIPI-118: a temporary, staging-only harness for the browser sign-in spike. Production is unchanged.

**Added**

- Staging only: a Cloudflare Browser Run binding (`BROWSER`) and a page at `/api/spike/browser`, behind the owner's sign-in. From it the owner starts a guarded browser at a login page, takes over through Live View (with Browser Run's handoff), checks where the page is and whether the design's "candidate" rule would fire, then replays the captured cookies the way MiPi's vault sends them (Worker fetch, `User-Agent: mipi/<version>`, same-host redirects only), with the browser closed first. That answers spike steps 1 to 5 and 7, and the deploy answers step 8.
- Nothing is stored. Cookie values never leave the Worker (names and short digests only), reads report status, title and signals but never the page, and the Live View link is returned only in the reply that minted it. Sign-in sessions are never recorded.
- Outside staging, or without the binding, every path under `/api/spike/browser` answers `404`.

**Changed**

- Nothing.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None. Nothing is stored, so rolling back is safe. The harness, its page and the staging binding are removed once the spike's answers are in MIPI-118.
