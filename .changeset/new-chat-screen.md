---
"mipi": minor
---

MIPI-129, MIPI-108: the new chat screen.

**Added**

- Stop, beside the message box while a reply runs (or Esc when nothing else is open). Queued web messages come back to that chat's draft. **Send now** puts a queued message into the running reply.
- Each bot keeps its own unsent draft while you switch between them. Drafts are never stored, so a reload clears them.
- A sent message shows at once, and comes back to the box if MiPi refuses it. You can keep typing while offline.
- Model and thinking pickers under the message box, for the open chat.
- Copy on every reply. A button to hide the sidebar.

**Changed**

- A flat sidebar, a slim header and a narrow reading column, in Inter, light and dark.
- Enter sends, and Shift+Enter adds a line. On a touch keyboard Enter adds a line and the button sends.
- Tool calls fold into one quiet line, with their results behind it. Show system entries brings back the full cards.
- Side chats have their own list. Workbench opens from the header and the sidebar, in place of the phone's bottom tabs.
- Errors show in one place, on every screen. A Stop or Send now that didn't happen says why.

**Fixed**

- Scrolling up is never pulled back down by a reply being written, and loading earlier messages keeps your place.

**Pi Durable**

- None.

**Migration**

- None.
