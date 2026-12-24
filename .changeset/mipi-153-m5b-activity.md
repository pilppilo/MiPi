---
"mipi": minor
---

MIPI-153: an activity list for the owner's computers (Milestone 5b).

**Added**

- Settings → Computers → **Activity**, for all PCs and for each one: turning Computers on or off, pairing, revoking and removing (also a PC that signed itself out), folder changes, approval cards and their answers, **End now**, and every read, change, listing and command with how it ended. A command that was stopped, or cut off by a restart, shows as not finished. Calls refused to a reminder, the relay, another bot or a cobot show with no PC.
- `pnpm computers audit [--computer <id>] [--limit <n>] [--before <row id>]` prints the same rows. Both also work while Computers is off, and a removed PC's rows stay.
- The list keeps the newest 500 rows and is in backups. It never holds file contents, command output, codes or tokens. It does hold the start of each command, so a password typed into a command can be read there.
- `docs/computers.md`: the activity list, a production checklist, updating pi-env, and troubleshooting.

**Changed**

- A gateway's admin request carries the URL's query (`GatewayAdminRequest.query`).

**Fixed**

- Nothing.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None. A new table, `app_pc_audit`, is made on first use. Not one-way: an older build leaves it alone.
