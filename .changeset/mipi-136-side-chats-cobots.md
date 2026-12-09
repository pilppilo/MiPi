---
"mipi": minor
---

MIPI-136: Side chats are your own plain chats, and cobots are workers a bot makes, branched under it in the sidebar. Helpers (a tool's subagents) leave the sidebar for the Workbench.

> [!WARNING]
> **One-way:** every conversation an older build stored as a cobot (all of them your side chats) becomes a side chat (`kind: "chat"`) under no bot, and the data is marked `conversation_kinds = 2`. An older build reads a side chat as nothing it knows: it can't archive, restore or list it. From this release on, a build that doesn't know the stored conversation kinds refuses to start. To roll back past it, restore the backup taken before the upgrade.

**Added**

- `create_cobot(name, purpose, profile, task?)` and `message_cobot(name, text)` for MiPi and purpose bots on `default`. A cobot has its own name, purpose (its fixed instructions) and profile, works for its bot with the bot's vault access, and answers its bot as a follow-up, within the same hop limit as `message_bot`. A bot makes them without asking you, on your turns, reminder runs and bot turns alike. Once the chat has read outside content or holds private data from a site, it asks first (MIPI-120). The cobot takes over those sites as soon as it is made, even if its task is then held by a gate, and its task counts as untrusted when the chat could see outside content (MIPI-119), so making one can't launder either. A task past the hop limit is refused before any cobot is made. A bot has at most 10 live cobots, each with its own name (ignoring case); a cobot can't make cobots.
- Rename and archive for a side chat in its header. A side chat is archived and restored on its own, never with a bot, and its reminders hold while it is archived.
- Settings → Archived lists archived side chats.
- A cobot's details panel and its Settings → Archived row show the purpose its bot gave it.
- The startup guard refuses data with conversation kinds newer than the build (`app_meta.conversation_kinds`).

**Changed**

- **New side chat** (web) and `/new` (Telegram) start a side chat of your own, under no bot, instead of a cobot under the open bot. The web command is `chat.create`; a page from before this release that still sends `cobot.create` is told to reload.
- A side chat, a chat from before bots and a fork act for no bot: they are offered everyday tools, never the Vault's or a bot's, and never match a vault grant. The `default` profile's vault tools moved to `botScopedTools`, offered only to MiPi, purpose bots and cobots.
- Restoring a chat from before bots makes it a side chat, not a cobot under MiPi.
- The sidebar shows each bot with its cobots branched under it, then a **Side chats** list. The folded **Helpers** row is gone: helpers show in the Workbench, and their activity, unread and approval dots still roll up to their bot.
- Archiving a bot takes its cobots with it, never a side chat.
- `list_cobots` and `archive_cobot`, the Workbench, the quick switcher and Settings → Archived call cobots "cobots" and side chats "side chats".
- Resetting a cobot's or side chat's profile falls back to the lane's default profile.
- A cobot's name must be unique among its bot's live cobots; restoring one whose name a live sibling took is refused until that one is archived.

**Pi Durable**

- None. No ledger changes.

**Migration**

- On the first start, every stored `cobot` becomes a `chat` and loses its parent bot (`splitSideChats`, once, flagged by `app.bots.chatsSplitAt`). Ids don't change, so Telegram bindings, reminders and transcripts stay with them. A side chat that was archived with its bot stays archived and comes back on its own. The startup profile sync then takes the vault's tools off them.
