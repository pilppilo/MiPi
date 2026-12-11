---
"mipi": patch
---

**Fixed**

- Lanes with Web Push off leave notices eligible for delivery, even when devices are still saved. Turning notifications on replaces a browser subscription made with an older lane key. Notification clicks return to the chat from Workbench and dismiss the quick switcher.
- Push requests reject invalid device IDs, cross-site config reads and invalid or oversized request bodies, and return a generic error if the agent is unavailable.
