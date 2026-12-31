## MiPi Bench: invalid

- **Base:** HEAD (2af325e). **Head:** HEAD (2af325e).
- **Case:** garden-plain, seed 1, 2 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Fault put into the head's mock:** {"kind":"missing-answer"}
- **Worker size, gzipped modules:** 1575.9 KiB → 1575.9 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.
- **Invalid:** round 1 head: 31 of 31 turns were wrong; turn 1: no answer
- **Invalid:** round 2 head: 31 of 31 turns were wrong; turn 1: no answer

| Metric | Base median | Head median | Paired change [50.0% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 19.1, n=40 | 18.8, n=40 | -0.4 [-0.6, -0.2] ms | 5.0 | invalid |
| warm turn: slowest 5, question to stored answer | 21.7, n=10 | 20.1, n=10 | -1.8 [-2.1, -1.5] ms | 5.0 | invalid |
| warm turn: question to first model request | 12.6, n=40 | 12.0, n=40 | -0.4 [-0.9, +0.1] ms | 5.0 | invalid |
| warm turn: model request bytes * | 37,517, n=40 | 35,863, n=40 | -1,655 [-1,655, -1,655] bytes | 0 | invalid |
| warm turn: web socket bytes * | 3,524, n=40 | 3,448, n=40 | -76 [-76, -76] bytes | 200 | invalid |
| streamed turn: question to first text * | 115.1, n=10 | not measured | not measured | 10.0 | invalid |
| session check, agent not woken * | 4.1, n=40 | 4.1, n=40 | 0.0 [-0.2, +0.1] ms | 2.0 | invalid |
| fresh: harness and workerd process start * | 726.7, n=2 | 708.5, n=2 | -18.2 [-27.9, -8.5] ms | 50.0 | invalid |
| fresh: first request, Worker start * | 36.4, n=2 | 41.4, n=2 | +5.0 [+2.5, +7.6] ms | 20.0 | invalid |
| fresh: connect to first snapshot, agent start * | 70.4, n=2 | 69.4, n=2 | -1.0 [-2.1, 0.0] ms | 20.0 | invalid |
| fresh: first turn * | 63.6, n=2 | 60.6, n=2 | -3.0 [-3.1, -3.0] ms | 20.0 | invalid |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 2af325e. Run b4054f6a-4622-4978-b964-87755b8be389, 2026-12-31T00:12:06.331Z.
