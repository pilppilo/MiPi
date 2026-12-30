## MiPi Bench: invalid

- **Base:** HEAD (11cd031). **Head:** HEAD (11cd031).
- **Case:** garden-plain, seed 1, 2 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Fault put into the head's mock:** {"kind":"stale-answer"}
- **Worker size, gzipped JavaScript:** 1366.3 KiB → 1366.3 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.
- **Invalid:** round 1 head: 31 of 31 turns were wrong; turn 1: wrong answer: "Bench answer 0: the herbs need water on Thursday."
- **Invalid:** round 2 head: 31 of 31 turns were wrong; turn 1: wrong answer: "Bench answer 0: the herbs need water on Thursday."

| Metric | Base median | Head median | Paired change [50.0% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 19.3, n=40 | 18.4, n=40 | -0.8 [-0.8, -0.7] ms | 5.0 | invalid |
| warm turn: question to first model request | 12.6, n=40 | 12.4, n=40 | -0.2 [-0.5, +0.2] ms | 5.0 | invalid |
| warm turn: model request bytes * | 37,517, n=40 | 37,516, n=40 | -1 [-1, -1] bytes | 0 | invalid |
| warm turn: web socket bytes * | 3,523, n=40 | 3,522, n=40 | -1 [-1, -1] bytes | 200 | invalid |
| streamed turn: question to first text * | 114.8, n=10 | 114.8, n=10 | 0.0 [-1.3, +1.2] ms | 10.0 | invalid |
| session check, agent not woken * | 4.4, n=40 | 4.5, n=40 | +0.1 [-0.2, +0.3] ms | 2.0 | invalid |
| fresh: harness and workerd process start * | 726.7, n=2 | 718.1, n=2 | -8.6 [-9.4, -7.9] ms | 50.0 | invalid |
| fresh: first request, Worker start * | 33.2, n=2 | 33.4, n=2 | +0.2 [-0.9, +1.3] ms | 20.0 | invalid |
| fresh: connect to first snapshot, agent start * | 72.6, n=2 | 72.9, n=2 | +0.2 [+0.1, +0.3] ms | 20.0 | invalid |
| fresh: first turn * | 62.8, n=2 | 61.5, n=2 | -1.3 [-2.6, -0.1] ms | 20.0 | invalid |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 11cd031. Run c486321d-cdfe-4b19-90d4-22a78fc8e92e, 2026-12-30T23:07:33.538Z.
