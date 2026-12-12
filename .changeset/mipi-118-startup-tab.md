---
"mipi": patch
---

**Fixed**

- MIPI-118: after a fresh start the cloud browser no longer works in a hidden window. Chromium's DevTools port answers before its first window opens, and MiPi used to open its own tab in that gap, which landed behind Chromium's window: the owner watched a blank page while MiPi signed in out of sight. MiPi now waits up to 10 seconds for Chromium's own tab and opens one only if none comes.
- MiPi brings its tab to the front each time it uses the browser, so the Workbench shows the page MiPi is on.
- The browser guidance says the Workbench shows the same browser, so the model doesn't describe the owner's view as another machine.

**Pi Durable**

- No change.

**Migration**

- None.
