---
"mipi": patch
---

MIPI-161: upgrade the Pi Durable dependency family to 1.10.0.

> [!WARNING]
> **One-way:** Pi Durable 1.10.0 writes the per-conversation `pi.live` document as version 4 and tool tasks as `pi.tool` version 5. Pi Durable never deletes task rows, so once 1.10.0 has run one tool call, a 1.8.0 build's startup guard refuses to open ("Stored tasks are newer"). If 1.10.0 ran only text turns, the guard (which checks the storage schema and tasks, not documents) lets 1.8.0 open, and it then throws on each conversation's `pi.live` v4 document ("has newer version 4 than 3"). To recover, restore the exact pre-upgrade Worker build, then restore its matching pre-upgrade backup.

**Added**

- Nothing.

**Changed**

- The built-in model catalog follows pi-ai 1.10.0 (`test/fixtures/model-catalog.json`). Removed models: chats set to one move to the default the next time the agent opens (ledger L17), and the owner is told once. OpenCode Go: `hy3`, `hy4-preview`. OpenRouter: `amazon/nova-premier-v1`, `baidu/ernie-5.5-flash-preview:free`, `mistralai/devstral-2512`, `mistralai/mistral-large`, `mistralai/mistral-large-2407`, `mistralai/mistral-saba`, `mistralai/mixtral-8x22b-instruct`, `openai/gpt-3.5-turbo-0613`, `openai/gpt-3.5-turbo-16k`, `openai/gpt-4`, `openai/gpt-5-mini:batch`, `openai/gpt-5-nano:batch`, `openai/gpt-5-pro`, `openai/gpt-5-pro:batch`, `openai/gpt-5:batch`, `openai/o3`, `openai/o3-pro`, `openai/o3:batch`, `particle-ai/particle-1:free`, `ricursiveai/ripple-65b-preview`, `tencent/hy3`, `tencent/hy4-preview`. 26 models were added, among them OpenCode Go's `minimax-m4`, `muse-ember-1.1-free` and `subq-savant-1.4-free`.
- Pi Durable 1.9.0 sends only the prompt sections and tools that changed, in one `pi.system` entry, instead of resending the whole prompt when their order differs. MiPi's sections are static, so this changes nothing it sends today.

**Fixed**

- Nothing.

**Pi Durable**

- Upgrade `chord`, `pi-ai`, `pi-codemode`, `pi-durable`, `pi-schema` and `pi-telemetry` together from 1.8.0 to 1.10.0. Durable still pins `pi-images@0.1.1`, unchanged.
- Storage schema unchanged (SQLite v3). `pi.live` goes from v3 to v4 (a pending retry gains `from`) and `pi.tool` from v4 to v5; 1.10.0 migrates both from older versions, so data from 1.8.0 opens.
- Ledger: no entries added or closed. L2 (schema and task versions read before opening) and L14 (approval cards read a parked call from its task input) were rechecked against the new versions in `test/contract.test.ts`. The contract test now pins `pi.tool` v5, and the live-discovery test uses model ids that are outside the new catalog.
- 1.9.x also brings pi-env's fix for Windows Git Bash cutting off long commands (`PI_BASH_COMMAND`), which MIPI-153's PC tools will rely on.

**Migration**

- No MiPi data changes. Pi Durable migrates `pi.live` and `pi.tool` records as it reads them. Keep the pre-upgrade backup through the staging soak.
