---
"mipi": patch
---

MIPI-251: upgrade the Pi Durable dependency family, and the pi-env that computers install, to 1.12.0.

**Added**

- Computers: when a command runs into its time limit only because something it left running kept printing, the bot is told that the command itself had ended, with its exit code and run time. This needs pi-env 1.12.0 on the PC: run the install command there again.

**Changed**

- The built-in model catalog follows pi-ai 1.12.0 (`test/fixtures/model-catalog.json`). Removed models: chats set to one move to the default the next time the agent opens (ledger L17), unless you added that model yourself, and the owner is told once. OpenCode Go: `subq-savant-1.4-free`. OpenRouter: `inclusionai/ling-3.0-flash`, `nvidia/nemotron-3-nano-30b-a3b`, `scaledown/toolcall-fast:free`, `thinkingmachines/inkling-small`. 10 models were added, among them OpenCode Go's `kimi-k3.2-flash`, `subq-savant-1.4` and `subq-savant-1.5`.

**Fixed**

- A long chat at high thinking no longer gets stuck because the summary of its older messages hit a token limit. The summary may now be as long as the model allows. When a chat is summarized doesn't change.

**Pi Durable**

- Upgrade `chord`, `pi-ai`, `pi-codemode`, `pi-durable`, `pi-schema`, `pi-telemetry` and the pinned `pi-env` together from 1.11.0 to 1.12.0.
- Nothing stored changes version: SQLite schema 3, `pi.tool` 5, `pi.generation` 3, `pi.compaction` 1 and the other documents. A compaction cut off on one version finished on the other, in both directions, in a test by hand on Node SQLite with a fake model, not on a Durable Object.
- Ledger: L4 kept, though Pi Durable no longer caps the summary: its larger reserve now only decides when compaction starts, and the owner decides after staging whether it goes. L25 updated: the exit code on a timeout, output for programs, staged writes (not used) and macOS. It keeps the Windows installer workaround, since pi-env 1.12.0 still doesn't wait there for its old agent to exit. L26, L27 and L28 rechecked, no change.

**Migration**

- None. Not one-way. Paired PCs keep working on pi-env 1.11.0; Settings → Computers → **Check** says when one should run the install command again.
