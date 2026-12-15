---
---

MIPI-164: `AGENTS.md` sets the safety rules for setting up and repairing a PC with a bot's help, before any code.

**Added**

- `AGENTS.md`, under the owner's computers: the PC side wraps the pinned, unmodified `pi-env`, never a fork or a MiPi build of it. A bot may help set up, repair or re-pair a PC only if it is MiPi or a purpose bot with its computers switch on (never a cobot), on owner turns. Whether Computers is on is checked at call time, never by changing the tool list. Reading setup status needs no card; anything that changes the setup asks first on an approval card every time, and the card says so when the conversation has read untrusted content. A pairing code is made only after approval, shown only in the web app (never Telegram, Web Push or the relay), and never stored in the approval's record, the transcript, a tool result or an exported table. Folders a bot proposes are saved only from the approved card. The master switch, per-bot switches, revoke and remove stay in Settings.

**Changed**

- Nothing that runs.

**Fixed**

- Nothing.

**Pi Durable**

- No version change. Ledger: L25's wording no longer says MiPi builds no PC client; it says MiPi never forks or rebuilds `pi-env`, and the MIPI-164 setup client only wraps it. No code markers move.

**Migration**

- None. Nothing that runs changes. Not one-way.
