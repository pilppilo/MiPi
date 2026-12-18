---
"mipi": patch
---

MIPI-153 Milestone 4, groundwork: Pi Durable's coding tools can run on the owner's computers under MiPi's rules. No bot is offered them yet.

**Added**

- An environment for Pi Durable's `read`, `edit`, `write`, `bash` and `powershell` on a paired PC, working in one allowed folder. It checks every path itself, as asked and as the PC resolves it. Reads are text only: images and binary files are refused. Changing a file never goes through a link or NTFS junction, even one that stays inside the folder, and `edit` refuses a file that isn't valid UTF-8, which it would damage. Anything else a tool might ask for is refused.
- Wrappers for those five tools: one connection to the PC per call, opened at its first operation and closed when the call ends; output marked as data from the PC, streamed output included; the chat marked as holding that PC's data before the PC is asked anything; and a time limit on every command (2 minutes unless the bot asks for less or more, 10 minutes at most).
- Stopping a chat stops the command its call is running on the PC, and a command or write whose answer never came is reported as possibly done in part.

**Changed**

- The computers' tools share one set of refusal messages. `computer_read` and the other read tools behave as before.

**Fixed**

- Nothing.

**Pi Durable**

- No version change. Pi Durable's coding tools and `ExecutionEnv` types come in through `src/agent/pi/tools.ts`. Ledger: L25 names the further `pi-env` operations used, and what `write`, `edit` and `read` leave to MiPi.

**Migration**

- None. Nothing a bot can use changes. Not one-way.
