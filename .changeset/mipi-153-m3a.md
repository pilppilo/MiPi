---
"mipi": patch
---

MIPI-153 Milestone 3a: Settings → Computers. Turn your computers on or pause them, pair a PC, set its folders, check, revoke and remove it from the web app, and choose which bots may use them. The relay needs no secret of its own any more. No computer tools yet: reading files comes in Milestone 3b.

**Added**

- Settings → Computers (shown with the new `computers` capability), behind the normal sign-in: the master switch, a pairing code with the install command for Linux and Windows, each PC's status, folders, Check, Pair again, Revoke and Remove. Over `/api/computers/*`, the same calls as the admin API.
- The master switch, off by default on every lane. Off pauses computers: every PC's connection closes at once, new connects, token refreshes, pairing and checks are refused with `409` (never `400`/`401`, which `pi-env` would read as a removed PC), and the pairings stay, so the PCs reconnect by themselves when it is turned back on. While paused, each PC's helper retries up to every 30 seconds and each try wakes the agent: about 2,880 wake-ups a day per PC, documented in `docs/computers.md`. Stored in the exported table `app_pc_settings`.
- A per-bot switch for computers, off for every bot including MiPi. A cobot uses its bot's, including one made later or restored after a change. Core keeps it generic: `ConversationMetaState.toolGroups`, `conversation.configure`'s `toolGroups`, the `bot.toolGroups` capability, and profiles' opt-in `toolGroups` (the `computers` group, on `default` and `main`, holds no tools until Milestone 3b). The startup tool sync and a cobot's restore apply a bot's groups, so a later deploy never strips them. Moving a bot to a profile that lacks a group ("Just chat") turns that group off for it and its cobots, and moving it back never turns it on again by itself.
- `Connectors.gateway(owner)`: an extension's tools and routes reach its gateway's runtime while the agent is open.
- `pnpm computers on` and `pnpm computers off`.

**Changed**

- The relay signs the PCs' access tokens with a key derived from `MIPI_VAULT_KEY` (HKDF-SHA256, info `mipi-pc-token:v1`), so turning computers on needs no GitHub secret. `MIPI_PC_TOKEN_KEY` is retired: the deploy no longer reads, checks or ships it.
- `AGENTS.md`, `README.md`, `docs/computers.md`, `docs/cloudflare-access.md` and `docs/development.md` describe the switch, the per-bot toggle and the derived key.

**Pi Durable**

- No version change (1.10.0). No ledger change.

**Migration**

- After this deploy, computers are off on every lane, existing ones included: staging's paired PCs stay paired but disconnected until the owner turns on Settings → Computers, and each bot that should use them (MiPi included) needs its switch turned on.
- Paired PCs move to the new signing key by themselves: their old access tokens are refused once (`401`) and they refresh with their refresh tokens, which are hashes, not signatures. No PC needs pairing again.
- `MIPI_PC_TOKEN_KEY` can be deleted from each lane's GitHub Environment. The value already deployed stays on the Worker, unused.
- Not one-way: an older build ignores `app_pc_settings` and `toolGroups`. Rolled back, it needs `MIPI_PC_TOKEN_KEY` again for the relay, and the PCs refresh once more.
