---
"mipi": patch
---

MIPI-205: Settings and the model pickers show each model once, and leave out what the provider no longer serves.

**Added**

- Settings → Models & Providers marks a saved model that OpenCode Go no longer serves with **No longer offered** and a **Remove** button. It goes when you save the provider. A model is marked only while MiPi could read the provider's own list.

**Changed**

- A model you added by hand leaves the pickers, and can't be picked in Telegram, once the provider's live list stops serving it. While that list can't be read, it stays.
- When a model is both in the provider's catalog and added by hand, the catalog's version is the one shown and used, as chats already did. A price you typed still counts, and is the one thing you can change on it. A hand-added copy without a price is dropped the next time you save the provider, or when you clear its price.

**Fixed**

- The same model no longer shows twice in Settings and in the pickers, once as a bare ID.
- On a phone, a provider's page no longer runs off the right edge when a model's details are long. That hid the On switch and the arrows.
- **Fetch available models** ticks a catalog model you added by hand, and unticking it removes every copy.

**Pi Durable**

- No version change. Ledger: L16 now says that a provider's list has one row per ID.

**Migration**

- None, and not one-way. Chats already set to a model the provider no longer serves keep it until you pick another, and a default model has to be changed before it can be removed.
