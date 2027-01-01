---
"mipi": minor
---

MIPI-233: a plug tool you set to Allow runs without a card on your own turns and reminders, whatever private data the chat holds.

**Changed**

- **Allow means allow.** Before, once a chat had read private data from your PC, the Vault or another plug, an allowed tool still asked before every change, and since chats don't end, it never stopped. Now it runs on your own turns, on reminders, and on the turn that starts when you finish signing in to a plug. Public plugs are covered too, and `plug_list` no longer marks such tools as asking.
- **What this gives up:** if a web page or a service's answer tricks a bot, an allowed tool can change something, or carry private text out, with no card. That includes what the bot read on your PC. Set a tool you're unsure about to Ask first.
- Unchanged: Ask first asks, with its private-data warning, Block blocks, and a sign-in set to Ask every time asks. Turns started by another bot or the relay keep their rules, and so do the PC, Vault and browser cards and the rule for web addresses.
- Settings → Plugs and the docs say what Allow and Data trust now decide.

**Pi Durable**

- None.

**Migration**

- Nothing stored changes, and an older build can be rolled back to. Look over the tools you have on Allow before you deploy: ones that asked in a chat with private data now run.
