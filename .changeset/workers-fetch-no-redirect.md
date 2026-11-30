---
"mipi": patch
---

MIPI-92: OpenCode Go's model list, its usage and Test connection work on Workers again.

**Fixed**

- Cloudflare Workers refuse `redirect: "error"` ("won't be implemented at the edge"), so on staging OpenCode Go showed 0 models, the usage readout was unavailable, Test connection failed for every provider, and Diagnostics logged `provider.models_failed` and `provider.usage_failed` on every load.
- The three keyed requests now go through `fetchNoRedirect` (`src/lib/fetch-no-redirect.ts`). It asks for `redirect: "manual"` and refuses any 3xx itself: the body is cancelled unread, and the error is MiPi's own words, never the `Location` or a header. A key still goes only to the host it names.
- A redirect shows up as a reason of its own: usage reads "it answered with a redirect", and Test connection says "The provider answered with a redirect" instead of "Could not reach the provider".
- The Go model list cancels an unread error body, as usage already did, so the connection is let go.

**Added**

- `pnpm check` (`scripts/check-boundaries.ts`) refuses `redirect: "error"` anywhere under `src/agent/`, `src/doors/`, `src/extensions/`, `src/lib/` and `src/worker/`. The browser client keeps it, since browsers accept it.
- A workerd test builds a real `Request` from what the helper sends, and checks that a 301, 302, 303, 307 or 308 is refused with its body cancelled.

**Pi Durable**

- No version or ledger change. `src/agent/pi/models.ts` imports the helper from `src/lib/`, which has no Pi imports.

**Migration**

- None. Nothing stored changes.
