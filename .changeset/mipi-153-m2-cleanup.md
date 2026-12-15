---
"mipi": patch
---

MIPI-153: Milestone 2 cleanup from the setup feedback. A malformed relay key stops the deploy, `pnpm computers` gives clear errors and reads the lane from `MIPI_URL`, and the computers guide has PowerShell commands (setup feedback #2, #4, #7).

**Added**

- `pnpm computers` reads the lane's address from `MIPI_URL` when `--url` is left out, so a terminal needs it set once. `--url` still wins.
- `docs/computers.md` gives each command in PowerShell too: `$env:` variables, `curl.exe`, unpacking `pi-env` with `npm pack` and `tar`, and `.\pi-env.exe`.

**Changed**

- The deploy's "Check the vault key" step is now "Check the keys". It also refuses a `MIPI_PC_TOKEN_KEY` that is set but isn't 32 bytes of base64, before the backup and before anything ships. Before, the Worker refused it only at run time, and the relay stayed off on the lane. An unset key still deploys as `off`.

**Fixed**

- `pnpm computers` no longer prints a stack trace for missing credentials or a bad option such as `--url` with no value. A usage problem prints the problem and the usage line and exits 2. Missing credentials print one line and exit 1.

**Pi Durable**

- No version change (1.10.0). No ledger change.

**Migration**

- None. Not one-way.
