---
"mipi": patch
---

MIPI-186: upgrade the Pi Durable dependency family, and the pi-env that computers install, to 1.11.0.

**Added**

- Nothing.

**Changed**

- The built-in model catalog follows pi-ai 1.11.0 (`test/fixtures/model-catalog.json`). Removed models: chats set to one move to the default the next time the agent opens (ledger L17), and the owner is told once. OpenAI: `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `gpt-5-pro`, `o3`, `o3-pro`. OpenCode Go: `muse-ember-1.1-free`, `muse-spark-1.2-contributor`, `muse-spark-1.3-contributor`. OpenRouter: `inclusionai/ling-3.0-flash-vl`, `meta/muse-ember-1.1:free`, `meta/muse-spark-1.2-contributor`, `meta/muse-spark-1.3-contributor`, `z-ai/glm-4.5`, `z-ai/glm-4.5v`, `z-ai/glm-5-turbo`, `~google/gemini-hydrogen-latest`. 38 models were added, among them Claude Opus 5.6 and Sonnet 5.6, and OpenCode Go's `deepseek-v4.1-flash-fast`, `glm-5.3-fast`, `kimi-k3.1-pro-fast` and `muse-ember-1.1`.
- Computers: running the install command again updates pi-env, but keeps one of the same or a newer version, and on Linux leaves a running one alone. To restart it there: `systemctl --user restart pi-env`.
- Computers: `edit` also finds a file whose name differs from the path given only in macOS spellings or Unicode spaces, as `read` did. Every spelling tried is checked against the allowed folder and the denylist.

**Fixed**

- Computers, on Windows: Stop, a time limit and a lost connection end everything a command started, Git Bash's children included. Run the install command on the PC again to get this.
- Computers: `read`, `edit` and `write` take a path as written. A leading `@` (`@types/global.d.ts`) is no longer dropped, and `write` no longer replaces Unicode spaces in a name.
- A custom Gemini model whose ID has no version, such as `gemini-helium`, is sent a thinking level instead of a token budget.
- The web chat goes on loading messages missed in between when a later update widens the stretch that is missing, which Pi Durable 1.11.0 now shows as one gap.
- The stored usage of titles and the memory pass includes their reasoning tokens. Costs were already right.

**Pi Durable**

- Upgrade `chord`, `pi-ai`, `pi-codemode`, `pi-durable`, `pi-schema`, `pi-telemetry` and the pinned `pi-env` together from 1.10.0 to 1.11.0. Durable still pins `pi-images@0.1.1`, unchanged.
- Nothing stored changes version: SQLite schema 3, `pi.tool` 5, `pi.generation` 3, `pi.compaction` 1, `pi.live` 4 and the other documents. Data written by 1.11.0 opens on 1.10.0.
- Pi's `recordUsage` replaces MiPi's copy of it, and its `imageLimits` MiPi's copy of those. `Conversation.abort()` now returns the inputs it withdrew; `abortConversation` says why MiPi has no use for them.
- Ledger: L6 closed, pi-ai already asks for the 1-hour cache on OpenCode Go's Anthropic-format models. L18, L20, L23, L25 and L26 updated. L25 keeps the Windows installer workaround: pi-env 1.11.0 still doesn't wait there for its old agent to exit.

**Migration**

- None. Not one-way. Paired PCs keep working on pi-env 1.10.0; Settings → Computers → **Check** says when one should run the install command again.
