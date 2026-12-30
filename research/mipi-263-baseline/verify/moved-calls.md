## MiPi Bench: invalid

- **Base:** HEAD (11cd031). **Head:** HEAD (11cd031).
- **Case:** garden-tool, seed 1, 2 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Fault put into the head's mock:** {"kind":"moved-calls"}
- **Worker size, gzipped JavaScript:** 1366.3 KiB → 1366.3 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.
- **Invalid:** round 1 head: 31 of 31 turns were wrong; turn 1: 3 model requests, expected 2; tools called: list_cobots, list_cobots; expected list_cobots
- **Invalid:** round 2 head: 31 of 31 turns were wrong; turn 1: 3 model requests, expected 2; tools called: list_cobots, list_cobots; expected list_cobots

| Metric | Base median | Head median | Paired change [50.0% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 38.7, n=40 | 38.7, n=40 | +0.4 [+0.1, +0.7] ms | 5.0 | invalid |
| warm turn: question to first model request | 13.0, n=40 | 12.7, n=40 | -0.5 [-1.2, +0.3] ms | 5.0 | invalid |
| warm turn: model request bytes * | 82,518, n=40 | 78,729, n=40 | -3,789 [-3,789, -3,789] bytes | 0 | invalid |
| warm turn: web socket bytes * | 8,383, n=40 | 8,333, n=40 | -51 [-51, -51] bytes | 200 | invalid |
| streamed turn: question to first text * | 134.2, n=10 | 149.2, n=10 | +15.1 [+13.9, +16.3] ms | 10.0 | invalid |
| session check, agent not woken * | 5.0, n=40 | 4.7, n=40 | -0.3 [-0.7, +0.1] ms | 2.0 | invalid |
| fresh: harness and workerd process start * | 723.9, n=2 | 713.6, n=2 | -10.3 [-28.6, +8.0] ms | 50.0 | invalid |
| fresh: first request, Worker start * | 33.7, n=2 | 35.9, n=2 | +2.2 [-1.3, +5.7] ms | 20.0 | invalid |
| fresh: connect to first snapshot, agent start * | 73.6, n=2 | 72.8, n=2 | -0.8 [-3.9, +2.2] ms | 20.0 | invalid |
| fresh: first turn * | 93.9, n=2 | 116.5, n=2 | +22.5 [+19.0, +26.1] ms | 20.0 | invalid |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 11cd031. Run 3e346643-2be9-4b73-a885-b520fb2b036f, 2026-12-30T23:08:02.427Z.
