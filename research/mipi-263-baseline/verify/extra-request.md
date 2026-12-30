## MiPi Bench: invalid

- **Base:** HEAD (11cd031). **Head:** HEAD (11cd031).
- **Case:** garden-plain, seed 1, 2 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Fault put into the head's mock:** {"kind":"extra-request"}
- **Worker size, gzipped JavaScript:** 1366.3 KiB → 1366.3 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.
- **Invalid:** round 1 head: 31 of 31 turns were wrong; turn 1: 2 model requests, expected 1; tools called: list_cobots; expected none
- **Invalid:** round 2 head: 31 of 31 turns were wrong; turn 1: 2 model requests, expected 1; tools called: list_cobots; expected none

| Metric | Base median | Head median | Paired change [50.0% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 19.0, n=40 | 39.0, n=40 | +19.6 [+18.9, +20.4] ms | 5.0 | invalid |
| warm turn: question to first model request | 12.2, n=40 | 13.2, n=40 | +0.6 [+0.1, +1.1] ms | 5.0 | invalid |
| warm turn: model request bytes * | 37,517, n=40 | 82,518, n=40 | +45,001 [+45,001, +45,001] bytes | 0 | invalid |
| warm turn: web socket bytes * | 3,523, n=40 | 8,383, n=40 | +4,860 [+4,860, +4,860] bytes | 200 | invalid |
| streamed turn: question to first text * | 114.7, n=10 | 136.6, n=10 | +21.0 [+20.0, +22.1] ms | 10.0 | invalid |
| session check, agent not woken * | 4.5, n=40 | 4.6, n=40 | +0.1 [0.0, +0.2] ms | 2.0 | invalid |
| fresh: harness and workerd process start * | 715.9, n=2 | 710.8, n=2 | -5.0 [-12.8, +2.7] ms | 50.0 | invalid |
| fresh: first request, Worker start * | 33.7, n=2 | 32.7, n=2 | -1.0 [-1.6, -0.4] ms | 20.0 | invalid |
| fresh: connect to first snapshot, agent start * | 71.5, n=2 | 74.2, n=2 | +2.7 [+1.9, +3.5] ms | 20.0 | invalid |
| fresh: first turn * | 60.9, n=2 | 94.8, n=2 | +33.8 [+32.9, +34.8] ms | 20.0 | invalid |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 11cd031. Run 5426b977-9812-4893-9dac-759e7bc37903, 2026-12-30T23:07:03.509Z.
