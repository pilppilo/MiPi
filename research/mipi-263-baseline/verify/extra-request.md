## MiPi Bench: invalid

- **Base:** HEAD (2af325e). **Head:** HEAD (2af325e).
- **Case:** garden-plain, seed 1, 2 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Fault put into the head's mock:** {"kind":"extra-request"}
- **Worker size, gzipped modules:** 1575.9 KiB → 1575.9 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.
- **Invalid:** round 1 head: 31 of 31 turns were wrong; turn 1: 2 model requests, expected 1; tools called: list_cobots({}); expected none; tools that answered: list_cobots; expected none
- **Invalid:** round 2 head: 31 of 31 turns were wrong; turn 1: 2 model requests, expected 1; tools called: list_cobots({}); expected none; tools that answered: list_cobots; expected none

| Metric | Base median | Head median | Paired change [50.0% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 18.6, n=40 | 38.0, n=40 | +18.8 [+17.1, +20.6] ms | 5.0 | invalid |
| warm turn: slowest 5, question to stored answer | 21.3, n=10 | 41.5, n=10 | +19.8 [+19.6, +19.9] ms | 5.0 | invalid |
| warm turn: question to first model request | 11.8, n=40 | 12.6, n=40 | +0.7 [+0.2, +1.1] ms | 5.0 | invalid |
| warm turn: model request bytes * | 37,517, n=40 | 82,518, n=40 | +45,001 [+45,001, +45,001] bytes | 0 | invalid |
| warm turn: web socket bytes * | 3,524, n=40 | 8,384, n=40 | +4,860 [+4,860, +4,860] bytes | 200 | invalid |
| streamed turn: question to first text * | 115.2, n=10 | 134.0, n=10 | +18.9 [+18.8, +19.0] ms | 10.0 | invalid |
| session check, agent not woken * | 4.2, n=40 | 4.3, n=40 | +0.1 [+0.1, +0.2] ms | 2.0 | invalid |
| fresh: harness and workerd process start * | 715.0, n=2 | 713.0, n=2 | -2.0 [-25.6, +21.7] ms | 50.0 | invalid |
| fresh: first request, Worker start * | 46.0, n=2 | 35.1, n=2 | -10.8 [-17.2, -4.5] ms | 20.0 | invalid |
| fresh: connect to first snapshot, agent start * | 73.2, n=2 | 70.4, n=2 | -2.8 [-5.4, -0.2] ms | 20.0 | invalid |
| fresh: first turn * | 60.3, n=2 | 89.7, n=2 | +29.4 [+28.7, +30.1] ms | 20.0 | invalid |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 2af325e. Run d07ba259-3f05-4681-ad3c-7b89e0512073, 2026-12-31T00:11:50.846Z.
