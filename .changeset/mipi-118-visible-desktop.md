---
"mipi": patch
---

**Fixed**

- MIPI-118: Before filling a Vault login, raise the matching Chromium window on the Workbench desktop. Refuse the fill when the window cannot be identified unambiguously.
- Also try to raise the window when opening a page, acting on it or handing it to the owner. A failed check leaves ordinary browsing available.
- Exercise the visible browser desktop after takeover in the sandbox image check, including a restored profile and a second window.

**Pi Durable**

- No change.

**Migration**

- None.
