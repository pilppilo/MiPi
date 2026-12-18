---
"mipi": minor
---

MIPI-153 Milestone 4, the tools: a bot whose computers switch is on can change files and run commands on the owner's PCs, after the owner's yes for 15 minutes or an hour.

**Added**

- `read`, `edit`, `write`, `bash` and `powershell` in the `computers` tool group (off for every bot until the owner turns it on; a cobot uses its bot's). They are Pi Durable's tools, wrapped with MiPi's rules. `read` never asks. The others ask once per chat and PC.
- `computer_use` chooses the PC and the allowed folder a chat works in. With one PC paired and one folder allowed, that one is used without choosing. The choice ends with a plain reset, a fork has none, and one that no longer holds is refused instead of swapped for another.
- `computer_list` says which PCs are revoked and which folder the chat works in.

**Changed**

- `read` replaces `computer_read`. It reads by line instead of by byte, up to 2,000 lines or 50 KB at a time, in the folder the chat works in.
- Bots with the computers switch on get the new tools and instructions at the next start, so each one's first message after that misses the prompt cache once.

**Fixed**

- Nothing.

**Pi Durable**

- No version change. Ledger: L25 no longer names `computer_read`, and lists the file operations under the tools that use them.

**Migration**

- None. A new document kind (`app.computer-workspace`) is made when a chat first chooses a folder. Not one-way.
