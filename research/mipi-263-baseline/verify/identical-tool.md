## MiPi Bench: no regression

- **Base:** HEAD (11cd031). **Head:** HEAD (11cd031).
- **Case:** garden-tool, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped JavaScript:** 1366.3 KiB → 1366.3 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 42.6 (P95 50.9), n=200 | 43.1 (P95 50.8), n=200 | -0.1 [-0.9, +2.0] ms | 5.0 | unchanged |
| warm turn: question to first model request | 14.4 (P95 17.9), n=200 | 14.4 (P95 18.3), n=200 | +0.1 [-0.3, +0.3] ms | 5.0 | unchanged |
| warm turn: model request bytes * | 82,518 (P95 89,987), n=200 | 82,518 (P95 89,987), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 8,383 (P95 8,390), n=200 | 8,383 (P95 8,390), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| streamed turn: question to first text * | 138.9, n=50 | 138.1, n=50 | -0.2 [-2.5, +1.9] ms | 10.0 | unchanged |
| session check, agent not woken * | 5.1 (P95 11.9), n=200 | 5.1 (P95 13.0), n=200 | 0.0 [-0.4, +0.4] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 760.2, n=10 | 763.3, n=10 | -12.9 [-18.8, +20.4] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 37.3, n=10 | 37.4, n=10 | +1.3 [-5.2, +6.6] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 78.3, n=10 | 78.1, n=10 | -1.1 [-2.5, +1.6] ms | 20.0 | unchanged |
| fresh: first turn * | 103.5, n=10 | 100.7, n=10 | -1.3 [-6.6, +3.1] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 11cd031. Run e10f453b-610b-4dbe-9ced-8fd295e2855e, 2026-12-30T23:04:03.470Z.
