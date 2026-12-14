---
"mipi": minor
---

**Added**

- Staging can show images from connected tools in chat and pass them to vision models. Tool images share the upload fitter and active image budget. Each result may include two images totaling at most 1 MiB after fitting.
- Connected tool calls can read up to 4 MiB of response data. Other requests retain their existing caps.

**Pi Durable**

- Ledger L24 documents the tool result guard and settlement used to reconcile image reservations.
