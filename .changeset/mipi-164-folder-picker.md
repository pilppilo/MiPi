---
"mipi": patch
---

**Added:** Settings → Computers has a folder picker, short computer IDs you can copy, and a warning when two computers share a name. MiPi and purpose bots with computers on get `computer_setup` (pairing status and the install command) and `computer_add_folder` (asks you, on a card with the exact path, to allow one more folder).

**Changed:** Folders are a list you add to and remove from, saved at once. The recovery command for a revoked computer is now the same one-liner with a one-time code, so it needs no npm and, on Windows, stops the running pi-env first. `pnpm computers pair` prints it too.

**Fixed:** Nothing tells you to run the plain install command on a revoked computer any more: it reports success there but changes nothing. Example paths no longer look like saved folders.

**Pi Durable:** Ledger L25 records that pi-env 1.10.0 keeps a refused login on a reinstall and never re-pairs through the device flow.

**Migration:** None. Not one-way. Bots with computers on get the two new tools from their next message.
