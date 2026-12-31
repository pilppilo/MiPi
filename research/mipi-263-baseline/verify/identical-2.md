## MiPi Bench: no warm turn regression

- **Base:** HEAD (2af325e). **Head:** HEAD (2af325e).
- **Case:** garden-plain, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1575.9 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 20.1 (P95 24.6), n=200 | 19.3 (P95 24.0), n=200 | -1.1 [-2.0, +1.1] ms | 5.0 | unchanged |
| warm turn: slowest 5, question to stored answer | 23.6, n=50 | 22.7, n=50 | -0.7 [-2.6, +0.7] ms | 5.0 | unchanged |
| warm turn: question to first model request | 13.2 (P95 15.6), n=200 | 12.8 (P95 15.6), n=200 | -0.3 [-0.8, +0.1] ms | 5.0 | unchanged |
| warm turn: model request bytes * | 37,517 (P95 39,254), n=200 | 37,517 (P95 39,254), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 3,524 (P95 3,541), n=200 | 3,524 (P95 3,541), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| streamed turn: question to first text * | 116.4, n=50 | 115.3, n=50 | -1.1 [-2.1, 0.0] ms | 10.0 | unchanged |
| session check, agent not woken * | 4.6 (P95 12.3), n=200 | 4.7 (P95 12.4), n=200 | -0.1 [-0.3, +0.4] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 724.7, n=10 | 726.1, n=10 | -3.8 [-17.5, +19.1] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 35.8, n=10 | 33.7, n=10 | -4.0 [-6.4, +4.7] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 73.5, n=10 | 73.3, n=10 | -0.3 [-1.4, +1.7] ms | 20.0 | unchanged |
| fresh: first turn * | 64.3, n=10 | 63.2, n=10 | -0.6 [-2.5, +2.1] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 2af325e. Run 26517dcf-6024-492b-a24d-639497b46908, 2026-12-31T00:07:45.358Z.
