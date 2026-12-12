---
"mipi": patch
---

MIPI-25 Spike (a): plain headful Chromium in a Cloudflare Container on staging, with a Live View for phone and desktop.

> [!WARNING]
> **One-way:** on staging only. Staging gains the `MipiSandbox` Durable Object class and its container. A staging rollback can't cross this release; removing the class later needs a forward deploy that deletes its storage. Production is unchanged: its `exports` don't list the class.

**Added**

- `MipiSandbox` (`src/extensions/optional/cloudflare-sandbox/sandbox-do.ts`): a Durable Object that runs a container through `this.ctx.container` (scheduling policy `durable_object`, `standard-1`, internet on for the spike, 10-minute idle sleep). No `@cloudflare/sandbox`, no `nodejs_compat`, no Pi Durable import, and no secret goes into the container: the Live View forwards only the headers noVNC needs (never the owner's cookies, `Authorization`, the Access JWT or the host), and the Durable Object holds the WebSocket so an open Live View keeps the container awake.
- The `browser` image: Debian, Chromium, a virtual display and noVNC. No stealth plugins, automation flags or remote debugging.
- `GET /api/spike/sandbox` on staging, behind the owner's sign-in: start (desktop or phone screen), stop, status, and a Live View link. Production and lanes without the binding answer 404. The Live View page survives a reload or bookmark, and its WebSocket must carry this site's Origin.
- `check.yml` builds the image on every PR.

**Changed**

- `pnpm check`'s dry run passes `--containers-rollout none`, so it needs no Docker daemon.
- Staging's `wrangler.jsonc` has its own `exports`, which repeats `MipiAgent` next to `MipiSandbox`.

**Fixed**

- Nothing.

**Pi Durable**

- No version or ledger change.

**Migration**

- Staging only, one-way (above). The staging deploy now builds and pushes a container image, so it needs Docker on the runner (GitHub's has it), Workers Paid on the account, and a Cloudflare API token that may manage Containers.
