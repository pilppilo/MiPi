## MiPi Bench: invalid

- **Base:** HEAD (2af325e). **Head:** HEAD (2af325e).
- **Case:** garden-tool, seed 1, 2 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Fault put into the head's mock:** {"kind":"moved-calls"}
- **Worker size, gzipped modules:** 1575.9 KiB → 1575.9 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.
- **Invalid:** round 1 head: 31 of 31 turns were wrong; turn 1: 3 model requests, expected 2; tools called: list_cobots({}), list_cobots({}); expected list_cobots({}); tools that answered: list_cobots, list_cobots; expected list_cobots
- **Invalid:** round 2 head: 31 of 31 turns were wrong; turn 1: 3 model requests, expected 2; tools called: list_cobots({}), list_cobots({}); expected list_cobots({}); tools that answered: list_cobots, list_cobots; expected list_cobots

| Metric | Base median | Head median | Paired change [50.0% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 36.5, n=40 | 36.1, n=40 | -0.7 [-1.3, 0.0] ms | 5.0 | invalid |
| warm turn: slowest 5, question to stored answer | 39.7, n=10 | 59.0, n=10 | +17.8 [+17.7, +17.9] ms | 5.0 | invalid |
| warm turn: question to first model request | 12.1, n=40 | 11.6, n=40 | -0.4 [-0.5, -0.2] ms | 5.0 | invalid |
| warm turn: model request bytes * | 82,518, n=40 | 78,729, n=40 | -3,789 [-3,789, -3,789] bytes | 0 | invalid |
| warm turn: web socket bytes * | 8,384, n=40 | 8,334, n=40 | -51 [-51, -51] bytes | 200 | invalid |
| streamed turn: question to first text * | 135.5, n=10 | 148.4, n=10 | +12.5 [+11.3, +13.8] ms | 10.0 | invalid |
| session check, agent not woken * | 4.6, n=40 | 3.9, n=40 | -0.6 [-0.8, -0.5] ms | 2.0 | invalid |
| fresh: harness and workerd process start * | 709.1, n=2 | 706.7, n=2 | -2.4 [-14.2, +9.3] ms | 50.0 | invalid |
| fresh: first request, Worker start * | 37.7, n=2 | 34.4, n=2 | -3.3 [-3.7, -2.9] ms | 20.0 | invalid |
| fresh: connect to first snapshot, agent start * | 71.9, n=2 | 71.0, n=2 | -0.9 [-3.2, +1.3] ms | 20.0 | invalid |
| fresh: first turn * | 92.0, n=2 | 113.5, n=2 | +21.5 [+18.6, +24.5] ms | 20.0 | invalid |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 2af325e. Run ec974964-991d-43f6-ac5d-4bd50e7c3aa9, 2026-12-31T00:12:49.247Z.
