---
"mipi": minor
---

**Added**

- Staging can show images from connected tools in chat and pass them to vision models. Tool images share the upload fitter and active image budget. Each result may include two images totaling at most 1 MiB after fitting. Other lanes keep leaving plug images out for now.
- Connected tool calls can read up to 4 MiB of response data. Other requests retain their existing caps.

**Changed**

- On every lane, core now checks every tool image before it is kept: an image that wasn't fitted, verified and counted against the chat's image budget is left out with a note.
- Browser screenshots go through that same check. A model that can't read images, or a chat whose image budget is full, gets a note pointing to `browser_snapshot` instead of the screenshot, rather than a turn that fails on the budget.

**Pi Durable**

- Ledger L24 documents the tool result guard and settlement used to reconcile image reservations.
