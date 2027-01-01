---
"mipi": minor
---

MIPI-174 (a): a bot can keep a plan of the steps it is working through. This is the part behind it: the web app gets the plans now and shows them in the next change.

**Added**

- `update_plan`, for MiPi, every bot on the everyday tools and side chats: the bot writes its steps, each pending, in progress, completed or cancelled, for work of three steps or more. The plan outlasts a compaction and a restart. It never asks you, since it changes nothing outside its own chat.
- A plan made for another bot's work is shown only while the bot works on it. A finished plan in a chat goes once you write again; one with steps left stays.
- The web app is sent a working bot's plan with its row, and the plan of every chat open in a tab. An older tab ignores them.
- "What it can do" lists "Plan its work".
- For extensions: `conversationSummary`, what the owner sees of a conversation from outside it, and the action kind `local`, for a tool that changes only its own chat's state.

**Fixed**

- When MiPi restarted under a tab that stayed connected, the tab could go on showing bot work that had ended.

**Pi Durable**

- No version change, and no ledger change.

**Migration**

- The new tool and its section change the system prompt, so each chat's first message after the update reads it uncached once.
- Plans are a new document. An older build ignores it, so it can still be rolled back to.
