---
---

MIPI-279: `pnpm bench upgrade` checks plugs through an upgrade and a rollback. Development tooling only; nothing that runs changes.

**Added**

- `pnpm bench upgrade --base <ref>` puts base, head, base and head again on one stored database with mock services, and fails when a plug, a sign-in or a renewal doesn't survive. It runs unattended (`bench/README.md`).
- `check.yml` runs it on `main`, and on every pull request that changes the Worker or the bench, so staging deploys only when it passed. A change marked one-way is checked without going back.

**Fixed**

- The bench's mock sign-in service refuses a renewal that isn't a proper `refresh_token` request. Before, it accepted any.
