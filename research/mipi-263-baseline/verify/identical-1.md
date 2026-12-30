## MiPi Bench: no regression

- **Base:** HEAD (11cd031). **Head:** HEAD (11cd031).
- **Case:** garden-plain, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped JavaScript:** 1366.3 KiB → 1366.3 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 19.6 (P95 24.4), n=200 | 19.7 (P95 24.5), n=200 | -0.3 [-0.4, +1.4] ms | 5.0 | unchanged |
| warm turn: question to first model request | 13.0 (P95 15.6), n=200 | 12.8 (P95 15.4), n=200 | -0.1 [-0.6, +0.9] ms | 5.0 | unchanged |
| warm turn: model request bytes * | 37,517 (P95 39,254), n=200 | 37,517 (P95 39,254), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 3,523 (P95 3,540), n=200 | 3,523 (P95 3,540), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| streamed turn: question to first text * | 115.8, n=50 | 115.7, n=50 | -0.3 [-0.8, +1.5] ms | 10.0 | unchanged |
| session check, agent not woken * | 4.9 (P95 12.4), n=200 | 4.8 (P95 12.5), n=200 | 0.0 [-0.4, +0.5] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 735.9, n=10 | 735.1, n=10 | -3.2 [-15.4, +13.4] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 39.8, n=10 | 35.8, n=10 | -4.2 [-10.7, +4.4] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 74.3, n=10 | 74.1, n=10 | -0.3 [-3.9, +1.7] ms | 20.0 | unchanged |
| fresh: first turn * | 65.2, n=10 | 64.8, n=10 | -0.4 [-2.0, +0.8] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 11cd031. Run cbaa4f83-9bf8-4235-b8a8-7e7e6c9a0cd0, 2026-12-30T23:01:36.737Z.
