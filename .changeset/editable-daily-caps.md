---
"mipi": minor
---

MIPI-180: change the daily round and spend caps in Settings → Usage, without a deploy.

**Added**

- **Settings → Usage → Daily caps.** The round cap and the spend cap each open an edit page: a number of rounds, a dollar amount or **No cap**, and **Reset to default**. Each row says whether the cap is the lane's default or your own. Your value stands over restarts, deploys and midnight.
- **Protocol.** A web command, `usage.caps.update`, behind a new `usage.configure` capability. An older agent keeps the read-only page. No model tool, bot, relay route or extension can change a cap.
- `UsageReadout` says the lane's default caps and whether a cap is your own (`runs.defaultCap`, `runs.custom`, `capDefault`, `capCustom`).

**Changed**

- `MIPI_DAILY_RUN_CAP` and `MIPI_DAILY_SPEND_CAP` are now starting defaults: they apply until you set your own.
- A changed cap applies at once. Bot replies the cap held are delivered, new bot work is accepted, and a memory pass that waited for the spend cap no longer waits for midnight. A run the cap already ended stays ended, and a one-time reminder already put off until midnight still waits.
- Reaching a raised cap later the same day sends its notice again.
- "Scheduled runs" is now "Reminders & bot work", which is what the round cap counts. The page says when that cap is reached or 0, and the notices say where to raise a cap.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None. New optional fields: `limitOverride` and `cap.noticeGen` on `app.proactive`, `limitOverride` and `noticeGen` on `app.spend`, and `heldFor` on `app.memory-pass` marks. An older build ignores them and goes back to the lane's caps.
