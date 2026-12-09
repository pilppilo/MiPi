---
"mipi": minor
---

MIPI-131: the quick switcher. Ctrl+K (⌘K on a Mac), or Search in the sidebar, opens a box to type a bot's or side chat's name into, and Enter opens it.

**Added**

- `Ctrl/Cmd+K` from anywhere opens the quick switcher, and pressing it again closes it. It beats the browser's own Ctrl+K, and waits while New bot is open.
- It finds MiPi, the purpose bots and their side chats by name, ignoring case and accents: the whole name first, then its start, a word's start, anywhere in it, then its letters in order ("grc" finds Groceries). A side chat is found by its bot's name too, and ranks by whichever of the two matches better. With nothing typed, the most recently active come first. A bot's helpers (subagents) are never offered.
- Archived chats are hidden unless "Include archived" is ticked, and the box is unticked each time it opens.
- Up, Down, Home and End move, Enter or a click opens, and Esc closes it without stopping a reply. Each row shows the bot's mark, its side chat's bot, an Archived tag, and the same dots as the sidebar.
- A picked chat opens in the space shown, over Settings, and the composer takes focus on a desktop. Closed without a pick, focus goes back to where it was.
- A Search row at the top of the sidebar opens it, with the shortcut beside it on a desktop. On a phone it is in the drawer only.
- Results come in sections from providers, so message search (MIPI-132) can join as one more.

**Pi Durable**

- No change.

**Migration**

- None: nothing is stored.
