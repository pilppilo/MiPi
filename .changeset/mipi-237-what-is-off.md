---
"mipi": patch
---

MIPI-237: A bot knows what is switched off for it, and where you turn it on.

**Added**

- **Bots look it up instead of guessing.** Ask a bot why it can't use your computer, and it checks first: whether the main Computers switch is off, the bot's own, or both, and where they are. Where Computers can't run on your MiPi at all, it says that instead of sending you to a switch.
- **MiPi tells more, since it manages the others.** It can say why its browser can't be used, and which plugs only other bots have. Other bots don't mention those plugs.
- A side chat says that it can't use computers, plugs or the Vault, and points you to MiPi or a purpose bot.
- **Ask any bot which version of MiPi is running.**
- **What it can do** has a new row, **Check its own setup**.
- `pnpm eval:status` runs five made-up cases on real models. It sends nothing without `--send`. On GitHub, the evals workflow can run it on demand.

Bots still can't switch anything on. The lookup contacts no computer, browser or service, and answers only you, your reminders and work you started: never the relay.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None. Every bot's instructions grow by a few lines, so the first message after the update doesn't use the prompt cache.
