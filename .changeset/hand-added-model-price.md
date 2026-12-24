---
"mipi": patch
---

MIPI-189: a model you added by hand without a price now counts at its provider's catalog price, so the daily spend cap can stop work on it.

**Added**

- Settings → Usage says **No price** instead of $0.00 for a model no price is known for, with a note that the daily spend cap doesn't count it.

**Changed**

- The Pricing boxes under a model's Fine-tune say what leaving them empty does.

**Fixed**

- A hand-added model with empty prices was counted at $0, even after pi-ai's catalog listed the same model with a price. It now uses the catalog price of its own provider and ID, never another provider's. A price you typed still wins, 0 included.
- A hand-added model that pi-ai's catalog has listed since can be saved again. Before, its price couldn't be changed: saving was refused with "save an override instead".

**Pi Durable**

- No version or ledger change.

**Migration**

- Nothing stored changes, and usage already recorded stays as it was. A lane whose model was counted at $0 starts to count it, so reminders and bot work can reach the daily spend cap. Not one-way.
