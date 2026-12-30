## MiPi Bench: regressed

- **Base:** HEAD (11cd031). **Head:** HEAD (11cd031).
- **Case:** garden-plain, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Fault put into the head's mock:** {"kind":"delay","ms":50}
- **Worker size, gzipped JavaScript:** 1366.3 KiB → 1366.3 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 21.1 (P95 26.2), n=200 | 72.4 (P95 76.9), n=200 | +51.9 [+50.4, +53.0] ms | 5.0 | regressed |
| warm turn: question to first model request | 14.0 (P95 17.6), n=200 | 13.8 (P95 17.4), n=200 | +0.4 [-1.5, +0.6] ms | 5.0 | unchanged |
| warm turn: model request bytes * | 37,517 (P95 39,254), n=200 | 37,517 (P95 39,254), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 3,523 (P95 3,540), n=200 | 3,524 (P95 3,541), n=200 | +1 [+1, +1] bytes | 200 | unchanged |
| streamed turn: question to first text * | 116.7, n=50 | 166.3, n=50 | +50.0 [+48.9, +50.9] ms | 10.0 | regressed |
| session check, agent not woken * | 5.1 (P95 12.3), n=200 | 5.1 (P95 12.3), n=200 | -0.2 [-0.5, +0.5] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 749.8, n=10 | 751.1, n=10 | +5.9 [-7.6, +20.7] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 35.2, n=10 | 38.2, n=10 | +2.3 [-4.0, +10.3] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 78.0, n=10 | 80.0, n=10 | +0.8 [-2.8, +3.6] ms | 20.0 | unchanged |
| fresh: first turn * | 65.9, n=10 | 117.5, n=10 | +51.9 [+47.4, +56.7] ms | 20.0 | regressed |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 11cd031. Run d671c3de-5422-453a-b173-aae24ae95cc3, 2026-12-30T23:05:32.887Z.
