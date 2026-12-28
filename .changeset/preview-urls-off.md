---
"mipi": patch
---

MIPI-173: a deploy no longer turns Cloudflare's preview URLs back on.

**Added**

- Nothing.

**Changed**

- `wrangler.jsonc` sets `preview_urls: false`, which both staging and production use. Preview URLs (Cloudflare's docs also call them Version URLs) give each deployed version an address of its own, outside the Cloudflare Access sign-in. The ordinary `workers.dev` address is unchanged.

**Fixed**

- Preview URLs that were disabled by hand came back on after a deploy.

**Pi Durable**

- No version or ledger change.

**Migration**

- Nothing to do: the next deploy of each lane applies it. Not one-way. A rollback to an older build can turn preview URLs back on; `docs/cloudflare-access.md` says where to check.
