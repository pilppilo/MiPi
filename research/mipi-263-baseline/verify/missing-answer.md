## MiPi Bench: invalid

- **Base:** HEAD (11cd031). **Head:** HEAD (11cd031).
- **Case:** garden-plain, seed 1, 2 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Fault put into the head's mock:** {"kind":"missing-answer"}
- **Worker size, gzipped JavaScript:** 1366.3 KiB → 1366.3 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.
- **Invalid:** round 1 head: 31 of 31 turns were wrong; turn 1: no answer
- **Invalid:** round 2 head: 31 of 31 turns were wrong; turn 1: no answer

| Metric | Base median | Head median | Paired change [50.0% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 18.2, n=40 | 19.4, n=40 | +1.0 [+0.9, +1.1] ms | 5.0 | invalid |
| warm turn: question to first model request | 12.4, n=40 | 11.9, n=40 | -0.5 [-1.1, +0.2] ms | 5.0 | invalid |
| warm turn: model request bytes * | 37,517, n=40 | 35,863, n=40 | -1,655 [-1,655, -1,655] bytes | 0 | invalid |
| warm turn: web socket bytes * | 3,523, n=40 | 3,447, n=40 | -76 [-76, -76] bytes | 200 | invalid |
| streamed turn: question to first text * | 114.9, n=10 | not measured | not measured | 10.0 | invalid |
| session check, agent not woken * | 4.5, n=40 | 4.4, n=40 | -0.3 [-0.8, +0.2] ms | 2.0 | invalid |
| fresh: harness and workerd process start * | 717.2, n=2 | 717.5, n=2 | +0.3 [-2.5, +3.0] ms | 50.0 | invalid |
| fresh: first request, Worker start * | 44.3, n=2 | 37.1, n=2 | -7.2 [-11.8, -2.7] ms | 20.0 | invalid |
| fresh: connect to first snapshot, agent start * | 71.7, n=2 | 71.7, n=2 | 0.0 [-0.1, 0.0] ms | 20.0 | invalid |
| fresh: first turn * | 63.6, n=2 | 63.4, n=2 | -0.3 [-0.3, -0.2] ms | 20.0 | invalid |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 11cd031. Run a23ee5fe-cd2c-4b79-862a-db6fb9ccea27, 2026-12-30T23:07:19.224Z.
