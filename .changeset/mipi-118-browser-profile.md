---
"mipi": patch
---

**Added**

- MIPI-118 saves the cloud browser's profile encrypted in R2 and restores it on the next start. Settings → Browser can clear it.

**Changed**

- The idle alarm stops Chromium before saving. The container timeout allows two extra minutes for shutdown.

**Fixed**

- Persistent site sign-ins survive a normal stop or idle shutdown.
- A stop right after start, before Chromium launched, keeps the saved backup without logging a failed save.
- A stop forgets whether the profile was restored, and the profile key's raw bytes are zeroed once imported.

**Pi Durable**

- No change.

**Migration**

- Create the private R2 bucket `mipi-browser-profiles-staging` before deploying staging. Only staging binds it. Without a valid Vault key or binding, browsing remains temporary. Keep the previous key during rotation until a successful restore and stop. No stored agent data changes.
