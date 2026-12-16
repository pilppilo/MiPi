---
"mipi": minor
---

MIPI-153 Milestone 3b: bots can read the owner's computers, inside the folders the owner allowed, and find folders by name.

**Added**

- Four tools in the `computers` tool group (off for every bot until the owner turns it on in Settings → Computers; a cobot uses its bot's): `computer_list` (the PCs, online or not, and their folders), `computer_files` (a folder's entries), `computer_read` (a text file, 64 KB at a time) and `computer_folders` (folder names anywhere on the PC, never contents; MiPi and purpose bots only, a cobot is refused when it calls it). A short static section tells the bot how to use them, shown only where they are offered.
- Every call is checked when it is made, never by changing the tool list: only on the owner's own turns (a reminder, a wake, the relay or another bot is refused, with no card and no session), only while Computers is on, only on a PC that is online. A PC is named by id or name, or left out when only one is paired.
- Reads stay inside the allowed folders as asked and as the PC resolves them (`realpath`), so a symbolic link or NTFS junction can't lead out; paths with `.` or `..`, relative paths and shares are refused. A denylist keeps secrets out in every folder (`.env*`, `.dev.vars`, `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.netrc`, `.npmrc`, key files, password databases, `AppData` and the like). Files open with `noFollow`; a file with a NUL byte is binary and refused.
- Folder names come from pi-env's `opendir`/`readdir`, never a command: one level, folders only, links shown and never entered, secret and system folders hidden, and only a folder that resolves to itself is listed.
- What a PC says is untrusted: fenced as data, and a run that read it can't write memory. A chat that read a PC holds private data from `computer:<id>` (the egress lock), so a later web fetch or plug call that could carry it out asks the owner first.
- The owner can list folder names too: `POST /api/computers/folders` (Settings) and `pnpm computers folders --computer <id> [<folder>]`, refused with `409` while Computers is off.

**Changed**

- `docs/computers.md` describes the read tools, the denylist and how to check them on a lane.

**Fixed**

- Computer reads use the number of bytes returned by the PC to advance the next page, even when a page splits a UTF-8 character.
- Computer reads refuse paths beneath sensitive directories and roots that resolve to the PC's home, one of its parent folders, or a whole drive. Folder discovery keeps link targets private and can find folders past large sets of files.

**Pi Durable**

- No version change. Ledger: L25 now names the file operations MiPi relies on for the read tools (`realpath`, `opendir`, `readdir`, `open` with `noFollow`, `pread`, `close`, `info.kind` and `info.size`), marked in `files.ts`.

**Migration**

- None. The tools appear only for a bot whose computers switch the owner turned on, and only work while Computers is on. Not one-way.
