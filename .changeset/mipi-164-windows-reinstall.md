---
"mipi": patch
---

**Added:** CI installs, reinstalls and fails to reinstall the pinned pi-env on a Windows runner.

**Changed:** Nothing.

**Fixed:** Running the Windows install command again on a paired PC no longer fails with "Access is denied (os error 5)" and leaves the PC offline. The script stops the installed pi-env and waits for it to exit first, and starts it again if the install fails.

**Pi Durable:** Ledger L25 records that pi-env 1.10.0 doesn't wait for its agent to exit on Windows, or restart it after a failed copy.

**Migration:** None. Not one-way. The same command fetches the fixed script.
