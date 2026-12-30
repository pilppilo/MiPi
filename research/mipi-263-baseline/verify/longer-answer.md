## MiPi Bench: invalid

- **Base:** HEAD (11cd031). **Head:** HEAD (11cd031).
- **Case:** garden-plain, seed 1, 2 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Fault put into the head's mock:** {"kind":"longer-answer"}
- **Worker size, gzipped JavaScript:** 1366.3 KiB → 1366.3 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.
- **Invalid:** round 1 head: 31 of 31 turns were wrong; turn 1: wrong answer: "Bench answer 1: the herbs need water on Monday. Check the soil first."
- **Invalid:** round 2 head: 31 of 31 turns were wrong; turn 1: wrong answer: "Bench answer 1: the herbs need water on Monday. Check the soil first."

| Metric | Base median | Head median | Paired change [50.0% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 18.8, n=40 | 19.5, n=40 | +0.7 [+0.3, +1.1] ms | 5.0 | invalid |
| warm turn: question to first model request | 13.0, n=40 | 12.8, n=40 | 0.0 [-0.5, +0.4] ms | 5.0 | invalid |
| warm turn: model request bytes * | 37,517, n=40 | 37,858, n=40 | +341 [+341, +341] bytes | 0 | invalid |
| warm turn: web socket bytes * | 3,523, n=40 | 3,545, n=40 | +22 [+22, +22] bytes | 200 | invalid |
| streamed turn: question to first text * | 115.6, n=10 | 115.0, n=10 | -0.5 [-0.9, -0.1] ms | 10.0 | invalid |
| session check, agent not woken * | 4.7, n=40 | 4.6, n=40 | -0.1 [-0.2, +0.1] ms | 2.0 | invalid |
| fresh: harness and workerd process start * | 723.3, n=2 | 734.0, n=2 | +10.7 [-19.1, +40.6] ms | 50.0 | invalid |
| fresh: first request, Worker start * | 30.8, n=2 | 40.4, n=2 | +9.6 [+6.7, +12.4] ms | 20.0 | invalid |
| fresh: connect to first snapshot, agent start * | 75.2, n=2 | 73.0, n=2 | -2.1 [-2.7, -1.6] ms | 20.0 | invalid |
| fresh: first turn * | 63.8, n=2 | 62.1, n=2 | -1.7 [-1.8, -1.5] ms | 20.0 | invalid |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 11cd031. Run 17f3a947-037f-4cc8-989c-032b7a1bfd43, 2026-12-30T23:07:47.964Z.
