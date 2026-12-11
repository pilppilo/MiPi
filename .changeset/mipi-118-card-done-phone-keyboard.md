---
"mipi": patch
---

MIPI-118: finish a browser step from the chat, and type in the browser on a phone.

**Added**

- The chat's "needs you in the browser" card has a Done button, next to Cancel and Open Browser. After doing the step in the Browser, you can come back to the chat and tap Done there instead of going back to the Browser. It answers the card the same way the Browser's Done does, and the bot hands the browser back as it carries on.
- On a phone or tablet, the Workbench's Browser shows a Keyboard button while you have the browser. It opens the on-screen keyboard, so you can type into the page (a username, a code). Before, the only way was the viewer's own keyboard button, hidden in a side bar at the edge of the view. A browser backend names its viewer's keyboard control (`BrowserLiveView.keyboardControl`); the cloud browser names noVNC's.

**Changed**

- Nothing.

**Fixed**

- Nothing.

**Pi Durable**

- No version or ledger change.

**Migration**

- None.
