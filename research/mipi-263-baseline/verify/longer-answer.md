## MiPi Bench: invalid

- **Base:** HEAD (2af325e). **Head:** HEAD (2af325e).
- **Case:** garden-plain, seed 1, 2 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Fault put into the head's mock:** {"kind":"longer-answer"}
- **Worker size, gzipped modules:** 1575.9 KiB → 1575.9 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.
- **Invalid:** round 1 head: 31 of 31 turns were wrong; turn 1: wrong answer: "Bench answer 1: the herbs need water on Monday. Check the soil first."
- **Invalid:** round 2 head: 31 of 31 turns were wrong; turn 1: wrong answer: "Bench answer 1: the herbs need water on Monday. Check the soil first."

| Metric | Base median | Head median | Paired change [50.0% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 19.2, n=40 | 18.1, n=40 | -1.1 [-1.3, -0.9] ms | 5.0 | invalid |
| warm turn: slowest 5, question to stored answer | 21.4, n=10 | 21.7, n=10 | -0.6 [-0.7, -0.5] ms | 5.0 | invalid |
| warm turn: question to first model request | 12.6, n=40 | 11.9, n=40 | -0.7 [-0.7, -0.6] ms | 5.0 | invalid |
| warm turn: model request bytes * | 37,517, n=40 | 37,858, n=40 | +341 [+341, +341] bytes | 0 | invalid |
| warm turn: web socket bytes * | 3,524, n=40 | 3,546, n=40 | +22 [+22, +22] bytes | 200 | invalid |
| streamed turn: question to first text * | 114.8, n=10 | 115.6, n=10 | +0.9 [+0.5, +1.2] ms | 10.0 | invalid |
| session check, agent not woken * | 4.3, n=40 | 4.3, n=40 | 0.0 [0.0, 0.0] ms | 2.0 | invalid |
| fresh: harness and workerd process start * | 708.3, n=2 | 722.7, n=2 | +14.4 [+11.5, +17.3] ms | 50.0 | invalid |
| fresh: first request, Worker start * | 38.3, n=2 | 34.6, n=2 | -3.7 [-7.0, -0.4] ms | 20.0 | invalid |
| fresh: connect to first snapshot, agent start * | 71.1, n=2 | 70.8, n=2 | -0.3 [-2.6, +2.0] ms | 20.0 | invalid |
| fresh: first turn * | 62.5, n=2 | 61.7, n=2 | -0.8 [-1.2, -0.5] ms | 20.0 | invalid |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 2af325e. Run 86ecf270-6102-4e6b-824d-f7d02c1626c5, 2026-12-31T00:12:34.915Z.
