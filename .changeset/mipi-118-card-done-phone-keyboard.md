---
"mipi": patch
---

MIPI-118: finish a browser step from the chat, and type in the browser on a phone.

**Added**

- The chat's "needs you in the browser" card has a Done button, next to Cancel and Open Browser. After doing the step in the Browser, you can come back to the chat and tap Done there instead of going back to the Browser. It answers the card the same way the Browser's Done does, and the bot hands the browser back as it carries on.
- On a phone or tablet, the Workbench's Browser shows a Keyboard button while you have the browser. It opens the on-screen keyboard, so you can type into the page (a username, a code). Before, the only way was the viewer's own keyboard button, hidden in a side bar at the edge of the view. If the view is still connecting, it says so instead of doing nothing. A browser backend names its viewer's keyboard control and the mark that says it's ready (`BrowserLiveView.keyboard`); the cloud browser names noVNC's button, ready once noVNC is connected.

**Changed**

- Done and Cancel on a "needs you" card in the chat hand the browser back at once, as the Browser's Done does, so the Browser shows "Watching · read-only" right away instead of after its next look.

**Fixed**

- After Done or Cancel on a "needs you" card, taking the browser over again right away could be undone a moment later, when the bot woke and handed back the take-over the card had been about. The bot now hands back only a take-over from before the answer. If you have the browser again, its next browser step waits for you.
- A card's buttons in the chat could be refused with "That approval is not ready. Try again." on the first tap after the agent had been asleep (you were away, or working in the browser). The agent now waits until it has read what its cards ask, as the Browser's Done already did.

**Pi Durable**

- No version or ledger change.

**Migration**

- None.
