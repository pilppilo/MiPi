---
"mipi": patch
---

MIPI-81: all-time usage by model and tool, live holds on every session snapshot, and Telegram `/usage` points to the web app.

**Added**

- `usage.read` (and the admin status's `usage`) carries all-time usage for the lane by provider and model (`models`) and, when any tool reported some, by tool (`tools`): input, output, cache read and write, reasoning and one-hour cache writes when reported, total tokens and estimated cost. Every conversation counts, archived bots, cobots, forks and subagents included, and providers turned off or deleted since keep their rows. A model id with slashes of its own (`openrouter/anthropic/claude-sonnet-4`) stays whole. A stored key that would leave an empty model or tool name can't break the readout.
- `session.snapshot` carries `holds` (paused, spend cap or a provider's limit, with each limit's line) whenever something holds MiPi. It reads no usage and asks no provider. A spend or limit commit sends a new snapshot only when the holds change, so the web app can show them without polling `usage.read`. A tab that connects after a hold expired on its own (a reset passed) brings the other open tabs up to date. With no tab open, nothing wakes MiPi to clear a hold.

**Changed**

- The readout reads every conversation's `pi.usage` once: today's spend measure and the breakdown share the scan. The admin status's read still writes nothing and asks no provider.
- Telegram `/usage` replies "Usage is in Settings → Usage in the web app." and `/help` says so. A provider limit with no reset time now says "Settings → Usage shows its windows."

**Pi Durable**

- No version or ledger change. `UsageState` (a public type) is re-exported through `src/agent/pi/durable.ts`.

**Migration**

- Nothing stored changes. Not one-way. An older web client ignores the new fields; this client reads an older agent's readout as an empty breakdown and its snapshots as holding nothing.
