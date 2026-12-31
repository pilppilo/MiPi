## MiPi Bench: invalid

- **Base:** HEAD (2af325e). **Head:** HEAD (2af325e).
- **Case:** garden-plain, seed 1, 2 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Fault put into the head's mock:** {"kind":"stale-answer"}
- **Worker size, gzipped modules:** 1575.9 KiB → 1575.9 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.
- **Invalid:** round 1 head: 31 of 31 turns were wrong; turn 1: wrong answer: "Bench answer 0: the herbs need water on Thursday."
- **Invalid:** round 2 head: 31 of 31 turns were wrong; turn 1: wrong answer: "Bench answer 0: the herbs need water on Thursday."

| Metric | Base median | Head median | Paired change [50.0% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 19.2, n=40 | 18.5, n=40 | -0.3 [-1.3, +0.6] ms | 5.0 | invalid |
| warm turn: slowest 5, question to stored answer | 21.5, n=10 | 21.8, n=10 | +0.5 [+0.2, +0.7] ms | 5.0 | invalid |
| warm turn: question to first model request | 12.0, n=40 | 12.7, n=40 | +0.7 [+0.7, +0.8] ms | 5.0 | invalid |
| warm turn: model request bytes * | 37,517, n=40 | 37,516, n=40 | -1 [-1, -1] bytes | 0 | invalid |
| warm turn: web socket bytes * | 3,524, n=40 | 3,523, n=40 | -1 [-1, -1] bytes | 200 | invalid |
| streamed turn: question to first text * | 115.1, n=10 | 115.0, n=10 | +0.3 [-0.2, +0.7] ms | 10.0 | invalid |
| session check, agent not woken * | 4.3, n=40 | 4.1, n=40 | -0.1 [-0.3, +0.1] ms | 2.0 | invalid |
| fresh: harness and workerd process start * | 698.7, n=2 | 719.5, n=2 | +20.8 [+19.3, +22.3] ms | 50.0 | invalid |
| fresh: first request, Worker start * | 39.1, n=2 | 33.8, n=2 | -5.2 [-9.1, -1.4] ms | 20.0 | invalid |
| fresh: connect to first snapshot, agent start * | 72.4, n=2 | 69.6, n=2 | -2.8 [-3.2, -2.4] ms | 20.0 | invalid |
| fresh: first turn * | 60.5, n=2 | 61.9, n=2 | +1.4 [+1.4, +1.5] ms | 20.0 | invalid |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 2af325e. Run c008ffd2-36e4-403f-a9ef-a21f400d7b11, 2026-12-31T00:12:20.634Z.
