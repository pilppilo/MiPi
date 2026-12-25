---
"mipi": minor
---

MIPI-201: No more cards for plug changes. What needs your yes waits in one list at the end of the turn, and one yes runs it.

**Added**

- **Not done yet:** a plug change that needs your yes no longer stops the bot. When its turn ends, MiPi shows one list of what waits, worded from the exact calls, on the web and on Telegram. Press **Yes** for one or all of them on the web, or answer with a plain "yes" or "yes 2" on any door. Any other answer runs nothing. What you say yes to runs exactly as listed, and the bot tells you what came of it.
- A web address MiPi refused to open because it hadn't seen it goes on the same list, if the turn ends without it being opened.

**Changed**

- `plug_call` no longer decides or asks: it declares what a call does, and core decides (`src/agent/permission.ts`, `src/agent/change-rule.ts`). `pnpm check` now refuses a card anywhere in the plugs extension but the file that sets plugs up (MIPI-203).
- On a turn the relay or another bot started, a change was refused outright when the chat held data from your PC, the Vault or an outside plug. It now goes on the list.
- A plug change may be up to 20,000 characters long and still wait for a yes. A card took 2,000.
- A plug whose Vault sign-in is set to **Ask every time** keeps the Vault's card.

**Pi Durable**

- No version change (1.11.0). Ledger: L29 added (internals). A call you said yes to runs as a nested tool task.

**Migration**

- One new document, `app.held-actions`, and two transcript entry kinds, `app.action-held` and `app.action-done`. An older build ignores them, so what waited then is not run. A card that was waiting at the upgrade still counts your answer. The changed tool description costs one prompt cache miss per chat. Not one-way.
