---
"mipi": patch
---

MIPI-199: Searching the web and reading from your plugs no longer ask you first.

**Added**

- One place in core (`src/agent/permission.ts`) decides whether a tool call runs. A tool only says what a call does (`action` on its registration). `web_search` and `plug_call` are the first on it; the others follow in MIPI-201 and MIPI-202.
- `pnpm check` refuses an extension that shows its own approval card or gate. The Vault, the computers and the browser keep theirs; plugs, web fetch, reminders and memory are listed until they move.

**Changed**

- Web search never shows a card, also when the chat has read outside content or holds private data.
- A plug call that only reads runs without a card, whether its tool is on Ask first or Allow, on every kind of turn. MiPi tells a read by the tool's name (`list_issues`) or its action (`workitem` with `list`). What it can't tell, and any tool that takes code or a query language, counts as a change, also when the code or a changing action sits inside another argument.
- Still asks or refuses: a plug's changes, by the same rules as before; a read with a web address in its arguments; every call under a sign-in set to Always ask; and a blocked tool, which never runs.
- What a search or a plug read returns still counts as outside content, and a plug's answers as private data, so what the chat does next is judged as before.
- `plug_list` and Settings → Plugs say that reading runs.

**Pi Durable**

- No change.

**Migration**

- None. Your plug settings stay as they are, and a card that was waiting still counts your answer. The changed tool descriptions cost one prompt cache miss per chat.
