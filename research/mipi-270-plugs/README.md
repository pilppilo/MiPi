# MIPI-270: MiPi's MCP client against the official one, with a plug in use

30 Dec 2026. `main` @ `629c849` against PR #296 @ `38640cd`, harness `0871494` (branch `mipi-270-mcp-bench`). One Linux x86 VM: Xeon 2.3 GHz, 2 cores, Node 22.24.0, workerd 1.20261201.1. `pnpm bench verify` passed all 9 controls there; tolerance 6.6 ms (`noise.json`). This isn't the ARM VM of the first baseline, so don't compare milliseconds between the two.

- `main-vs-pr296-<case>`: 10 paired rounds. `-20`: a second run of the two cases that were withheld, 20 rounds chosen before it started.
- `main-vs-main-<case>`: identical builds on two of the new cases. No metric was called better or worse.
- `main-vs-pr296-plugs`: the 19 untimed checks.
- `startup-cpu.json`: active time in the profiles of `wrangler check startup`, 10 pairs, made by `startup.mjs`.

The plug's server runs in the bench's process, so times hold no network round trip. These compare builds on one machine and don't predict production.
- `pr296-vs-fix-plug-large-20`, `main-vs-fix-plug-large-20`: PR #296 with its large-answer fix (`mipi-261-large-answers` @ `2ab8fbd`), harness `d3a58f7`. Taken after the VM restarted, so compare within a report, not with the earlier ones.
