---
"mipi": patch
---

MIPI-174: Bots now make a plan by themselves for a longer job. Before, they made one only when asked.

**Added**

- `pnpm eval:plans` checks on real models whether a bot plans a longer job before it starts and leaves short ones alone. It uses MiPi's whole prompt and every tool, with a made-up web. It sends nothing without `--send`, and the evals workflow runs it on demand.

**Changed**

- The planning instructions say to plan first, when not to, and give examples, in the prompt and in the tool itself. The rule to open long work with a line of text is gone: some models did that instead of planning.
- A bot that starts without a plan is reminded once when a job turns out to be long, and once to mark the steps that are done. A reminder goes on one request and is never kept in the chat; the tool result it was on is read uncached once more.

**Fixed**

- MiPi no longer says another bot did something, such as keep a plan, when the bot's answer doesn't show it.

**Pi Durable**

- No version change, and no ledger change. The reminders use the `beforeRequest` hook.

**Migration**

- The system prompt changes, so each chat's first message after the update is read uncached once. No stored data changes.
