---
"mipi": minor
---

MIPI-153 Milestone 4, the approval: one card lets one chat change files and run commands on one PC for 15 minutes or an hour. No bot is offered those tools yet.

**Added**

- An approval card can offer options with the yes, such as for how long. The first one is the default, and a client that doesn't know about options approves with it.
- The card for changing files and running commands on a PC: it names the PC, its folders and the risk, and asks for 15 minutes (the default) or 1 hour, counted from your answer. Several changes in one answer ask once. It never shows the call's arguments, since it approves a stretch of time and not one call.
- That time covers one chat on one PC. It ends when it runs out, and on a Stop, an archive or a reset of the chat, **End now** in Settings → Computers, a revoke or removal of the PC, or turning Computers off. A fork or another chat has none.
- Settings → Computers shows which chats may change files and run commands on each PC, and until when.

**Changed**

- `GET /api/computers/computers` and its admin twin list `access` per PC; `POST …/end-access` ends it.

**Fixed**

- Nothing.

**Pi Durable**

- No version change. Ledger: L14 says why this card hides the call's arguments.

**Migration**

- None. A new document kind (`app.halts`) and a private table (`app_private_pc_session_grants`, never in backups) are made when first used. Not one-way.
