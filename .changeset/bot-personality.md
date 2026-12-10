---
"mipi": minor
---

MIPI-147: a sharp & casual default personality, and a personality setting per bot.

**Added**

- **Default personality.** Every conversation gets a core `personality` section after the preamble and the bots playbook: sharp and casual, direct, low on ceremony, no flattery. It opens by saying it shapes tone only and never overrides core safety, untrusted-data handling, approvals or NO_SEND.
- **Presets and style notes.** MiPi and each purpose bot can use one of four presets (`default` Sharp & casual, `warm`, `playful`, `formal`), plus an optional style note of up to 500 characters. Invisible characters are stripped from the note, and it is fenced in the prompt so it can't close its own tag.
- **Bot Settings.** A Personality menu (the in-app menu, saved as soon as you pick) and a Style notes box with Save and Clear, for MiPi and purpose bots only. Picking a preset keeps a note you haven't saved yet, Clear empties the box only once the agent has cleared the note, and the note is counted and shown as it will be kept. They show only on agents that advertise the new `bot.personality` capability. A purpose bot's purpose is now labelled **Purpose**, so it reads apart from its personality.
- **Inheritance.** A new purpose bot starts on the default. A cobot copies its bot's personality when it's made, and later changes to the bot don't reach it. A fork keeps its parent's personality.
- **Protocol.** `conversation.configure` takes `personality` (`null`, or the default with no note, goes back to the default), and `ConversationSummary` carries it. The agent refuses it for cobots, side chats, forks and archived conversations. No model tool can set it.

**Changed**

- Every system prompt changes once, so each conversation's cached prompt prefix misses once on its first turn after the deploy. After that, the personality only changes the prompt when the owner edits it.

**Pi Durable**

- No version change and no ledger change. The purpose stays in Pi Durable's `instructions`, after every section.

**Migration**

- None. `personality` is an optional new field on `app.conversation` (still version 1); older builds ignore it, and the fixture databases pass unchanged.
