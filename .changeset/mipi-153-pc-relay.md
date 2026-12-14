---
"mipi": minor
---

MIPI-153 Milestone 2: MiPi is the relay a paired PC's `pi-env agent` dials out to. Pairing, revoking and a check are headless; there are no PC tools yet.

**Added**

- The optional `computers` extension (`src/extensions/optional/computers/`), off on a lane without the new secret `MIPI_PC_TOKEN_KEY`: the token endpoint (`POST /v1/oauth/token`, pairing code or refresh token), each PC's host socket (`/v1/servers/<id>/connect`, `pi-server.host.v5`) and one channel socket per session (`/v1/servers/<id>/channels/<id>`, `pi-server.channel.v1`), on the agent's own Durable Object. No new Durable Object class.
- A Web-standard client for pi-env's frames and sessions (`frames.ts`, `session.ts`): pi-env's own client imports `node:*` and can't run in workerd.
- Access tokens are HMAC-SHA256 signed with `MIPI_PC_TOKEN_KEY`, last an hour, and are checked in the Worker before the agent wakes and again in the agent against the PC's current grant, so a revoke is immediate. Refresh tokens are random, stored as SHA-256 hashes and rotated on use (the one replaced works for 10 more minutes, in case the answer was lost). Pairing codes are 20 base32 characters, single use, 15 minutes, stored hashed. A code bound to one PC re-pairs it and keeps its record.
- Headless admin through the deploy credentials: `pnpm computers list|pair|check|roots|revoke|remove --url …` (`scripts/computers.ts`, `/api/admin/gateways/computers/…`). `check` opens a session, sends `hello` and runs `echo mipi-check` (through Git Bash on Windows).
- The PC's idle ping (`{"type":"ping","version":2}`) is answered by Cloudflare's WebSocket auto-response, so an idle PC never wakes the agent.
- The gateways connector (`src/agent/gateways.ts`): how an extension serves a protocol of its own outside `/api`, before the owner's sign-in, with its own edge check, runtime, sockets, `app_private_*` tables and admin calls, without core or the Worker naming it.
- `docs/computers.md`: the secret, the two Access Bypass path apps (`v1/oauth/token`, `v1/servers`), installing `pi-env` 1.10.0 on Linux and Windows, and the Milestone 2 live checks.

**Changed**

- The web door's sockets are tagged `web`, and the agent's socket list, broadcasts and the `webSocketMessage`, `webSocketClose` and `webSocketError` handlers use the tag: a PC's sockets never reach the web door's parser or its broadcasts. An untagged socket from an older build is closed so it reconnects.
- The agent's `fetch` answers `404` to a path of a gateway that isn't active, so a forwarded relay request can never become a web session.
- `wrangler.jsonc` runs the Worker first for `/v1/*` and `/V1/*` too, so every `/v1` path the relay doesn't own answers a JSON `404`, never the web app's `index.html`.
- Tables named `app_private_*` are never exported or restored, besides the existing list.
- `docs/cloudflare-access.md`, `AGENTS.md`, `docs/development.md` and the deploy workflow name `MIPI_PC_TOKEN_KEY` (written `off` when unset).

**Fixed**

- Nothing.

**Pi Durable**

- No version change (1.10.0). Ledger: L25 promoted from watch to internals. It lists what the relay relies on in pi-env 1.10.0's unpublished relay protocol and wire protocol 1, with `pi-ledger L25` markers on the code.

**Migration**

- New tables: `app_pc_computers` (exported: id, name, roots), `app_private_pc_codes` and `app_private_pc_grants` (never exported). They're made on the first pairing; a lane that never pairs has none. After a restore every PC must be paired again (`pnpm computers pair --computer <id>` keeps its record).
- Rolling back works, but an older build doesn't know `app_private_*` and would put those tables (hashes, no plain tokens) in its backups and serve no `/v1`. Revoke or remove the PCs first if that matters. Not one-way.
