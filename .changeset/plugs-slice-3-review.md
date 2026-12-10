---
"mipi": minor
---

MIPI-139 (slice 3): Plugs show what a refresh changed, and keep nothing until the owner accepts it.

**Added**

- Settings → Plugs: **Refresh tools** on a plug that has tools now compares the service's list with the kept one. With nothing changed it says **No tool changes** and notes when it looked. With tools added, removed or changed, it shows a review: changed tools first (description before and after, or that the arguments changed), new tools, and tools that are gone. An allowed tool that changed is called out at the top, because it would run changed without a card. **Accept changes** keeps the new list, and by default sets the allowed tools that changed back to Ask first (the owner can untick that). **Discard** keeps the tools as they were.
- `POST /api/plugs/:id/refresh/accept` and `POST /api/plugs/:id/refresh/discard`. A review waits in memory for ten minutes under a random single-use token, bound to its plug, the plug's address and sign-in, and the tools kept when it was made. It's refused when expired, already answered, sent for another plug (which uses it up), after the plug moved or signed in again or out, or when the kept tools changed meanwhile. One review per plug: a newer refresh replaces it. Removing or moving a plug drops its review.
- `docs/plugs.md`: Review changed tools.

**Changed**

- Reconnecting an OAuth plug keeps the tools it had instead of listing them again (the owner refreshes and reviews as always); signing in again or disconnecting drops a waiting review. While a review waits, the tools' own settings can't be changed, and accepting returns the settings as they stand, so the page shows them at once.
- `POST /api/plugs/:id/refresh` answers `kind: "saved"` (the first list, kept as it comes), `"unchanged"` (only `fetchedAt` and the protocol version updated) or `"review"` (nothing kept). Added tools carry their description and whether the plug's default allows them; changed tools say what changed and whether they're allowed.

**Fixed**

- A server's tool named `__proto__`, `constructor` or `prototype` is no longer kept (it counts as dropped), and accepting a review defines a changed tool's Ask first setting instead of assigning it, so no tool name can reach a settings object's prototype.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- Nothing stored changes: reviews live in memory only. Rolling back works. Not one-way.
