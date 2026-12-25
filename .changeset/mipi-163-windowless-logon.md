---
"mipi": patch
---

MIPI-163: pi-env runs on Windows with no console window.

**Added:** Nothing.

**Changed:** The Windows install command has pi-env's scheduled task start it hidden, at once and at every sign-in. Stopping the task still stops pi-env. If hiding it fails, the install says so and pi-env's own task keeps the PC online.

**Fixed:** Closing the pi-env window no longer disconnects a Windows PC: there is no window to close.

**Pi Durable:** No version change; pi-env itself is unmodified. Ledger L25 records the changed task and when to remove it.

**Migration:** Run the install command again on each paired Windows PC. It keeps its ID, name and folders. Not one-way.
