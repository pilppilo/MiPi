---
"mipi": minor
---

MIPI-202: Reading a web page never asks you, and a page's text no longer enters the chat.

**Added**

- `web_fetch` takes a question with the address. A separate request to the chat's own model, with no tools, reads the page and answers it, and only the answer enters the chat. It still counts as outside content. An address in the answer that isn't on the page is removed. If that request fails, the call fails: the page itself is never given instead. Each page read costs one more model request, counted as the chat's.
- The address rule: while a chat holds private data, `web_fetch`, `browser_open` and plug reads open only an address MiPi has already seen, so a page that steers a bot can't have it put that data into an address. Seen is one from your message or a reminder, a search result, a page, or the answer of a plug or a Vault request, and the front page of a site seen that way. An address the bot wrote itself doesn't count, also when a service repeats it. Any other is refused, and the bot is told to search for it.
- Work a bot hands another, and the answer, take along the addresses in them that the sender had seen.

**Changed**

- No more cards for `web_fetch`, for opening a page in the browser or for a click. Typing into a page still asks while the chat holds private data, and so do signing in, turning the browser on and handing it to you.
- A plug read with a web address in its arguments no longer follows the tool's **Ask first** or **Allow**: it runs, or the address rule refuses it. What counts is a field for an address or a host, by its name or the tool's schema, and an `https://` link anywhere else. Text that only looks like an address (`example.com/x` in a search) no longer does.
- Search results no longer repeat the query to the bot.
- `pnpm check` refuses a card in the web fetch extension: it is off the list of those still to move.

**Pi Durable**

- No version change (1.11.0) and no ledger change.

**Migration**

- One new optional document per chat, `app.seen-addresses`, filled from the chat's history the first time it is needed. An older build ignores it and asks as before. A card that was waiting still counts your answer. The changed tool descriptions cost one prompt cache miss per chat. Not one-way.
