---
"mipi": patch
---

MIPI-168, first part: a phone's message box and model choice feel like a native app's. Wide screens don't change.

**Added**

- Phone: one pill with the model and its thinking effort, which opens a sheet with the models by provider, what each can do, and thinking as a slider. Picks save at once. The sheet follows the finger, and a flick puts it away.

**Changed**

- Phone: the message box is one line at rest and opens while you type or while it holds something. Send shows only when there is something to send.
- Phone: + stays pressable on a model that can't read images, and then says so.

**Fixed**

- A note about a refused picture goes once you type, or once the model can read it.
- The phone message box keeps its 17px text and closes when focus cannot return from the model sheet. A sheet closes when its models disappear, and stacked sheets keep lower layers inert.
- Model choices support arrow keys, and the thinking slider follows the finger that started the drag.

**Pi Durable**

- No version or ledger change.

**Migration**

- None. Not one-way.
