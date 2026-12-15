---
"mipi": patch
---

MIPI-153: `pnpm computers list` shows how each connected PC's idle ping was answered, so the auto-response check no longer needs the Cloudflare dashboard (setup feedback #5).

**Added**

- `GET /api/admin/gateways/computers/computers` (and so `pnpm computers list`) gives each online PC `lastAutoPongAt`, when Cloudflare's auto-response last answered its idle ping (`null` if it hasn't on this connection), and `fallbackPings`, the pings MiPi had to answer in code because they woke the agent. `fallbackPings` is kept on the host socket's attachment, so it survives hibernation; both reset when the PC reconnects.
- The gateways connector gives a runtime `GatewayContext.autoResponseAt(socket)` (`getWebSocketAutoResponseTimestamp`), without naming any extension.

**Changed**

- `docs/computers.md`'s idle-ping check uses `list` instead of the Durable Object's request count.

**Fixed**

- Nothing.

**Pi Durable**

- No version change (1.10.0). No ledger change: the exact ping text is still L25's.

**Migration**

- None. A host socket an older build accepted reports `fallbackPings: 0` until it reconnects. Not one-way.
