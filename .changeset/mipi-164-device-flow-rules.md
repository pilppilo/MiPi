---
---

MIPI-164: `AGENTS.md` replaces #185's setup rules with the device-code join, the `/v1/pair` install scripts and folder management, before any code.

**Added**

- `AGENTS.md`, under the owner's computers: a PC joins through `pi-env`'s own device flow (`/v1/oauth/device`), approved by the owner entering or opening its code in Settings → Computers, which says whether the PC is new or known. The device code and tokens never appear on screen, in the transcript, a tool result or an exported table. The edge checks the request before waking `MipiAgent`; at most 5 codes wait, for 5 minutes each, and none are given while Computers is off.
- The install scripts are exactly `GET /v1/pair/install.sh` and `GET /v1/pair/install.ps1`, served at the edge; they download the pinned `pi-env`, check its integrity hash and run `pi-env install`. Repair and update are re-running them. Access bypasses exactly `v1/oauth`, `v1/servers` and `v1/pair`.
- Folder names are listed one level at a time through `pi-env`'s `opendir`/`readdir`, never a shell, with links not followed and secret and system folders hidden; the Settings picker and a no-card tool share it, and the tool records the PC as a private origin. Adding a folder asks on a card every time and saves it for good. Removing a folder, approving a join, revoke, remove and the switches stay in Settings.

**Changed**

- #185's rules that a pairing code is made after a card and shown only in the web app, and that MiPi builds a client around `pi-env`, are gone: there is no code to carry and no MiPi client. Bots (MiPi or a purpose bot with its switch on, never a cobot, owner turns only) may read setup status, give the one-liner and list folder names. Nothing that runs changes.

**Fixed**

- Nothing.

**Pi Durable**

- No version change. Ledger: L25 now says MiPi ships no PC client, names what `pi-env install` already does (stops the agent, replaces the binary through a new file, restarts the old service on failure), and records that MIPI-164 will rely on the device flow and protocol 1's `opendir`/`readdir`/`close`. No code markers move.

**Migration**

- None. Nothing that runs changes. Not one-way.
