---
"mipi": minor
---

MIPI-213: the daily round cap limits bot work only. Reminders are never held by it.

**Added**

- When a bot's work ends at its round limit, the bot that asked is told too. Before, it was told only when the notice couldn't reach you, and otherwise kept waiting. Reading that is one more round of bot work.
- When bot work waits at the round cap, you are told once that day, also when no run was cut off.

**Changed**

- **Reminders** and a plug's sign-in that wakes a chat no longer count toward the daily round cap, and always run when it is used up or 0. The pause, the spend cap and a provider's limit still hold them, and a single run still ends after 8 rounds.
- **Bot work** may take 20 rounds in one run instead of 8. A run that answers both a reminder and bot work counts toward the cap but is never ended by it, and may take 20 rounds.
- The default cap goes from 50 to 100 rounds a day (`MIPI_DAILY_RUN_CAP`). A cap you set yourself in Settings → Usage stays.
- Settings → Usage and the notices say "bot work".

**Fixed**

- The heartbeat no longer accepts a used-up round cap as the reason a reminder is overdue, which would now hide one that is stuck.

**Pi Durable**

- No version change. Ledger: L7, L12, L19 and L27 say what the run cap and the round limits cover now.

**Migration**

- A cap of 0 used to stop reminders and background memory too. Now it pauses bot work only. To stop everything, set `MIPI_PAUSED`; a spend cap of $0 holds reminders, bot work and background memory.
- A one-time reminder that the old cap already put off until midnight still waits for midnight.
- No stored data changes. An older build can still be rolled back to, and counts reminders again.
