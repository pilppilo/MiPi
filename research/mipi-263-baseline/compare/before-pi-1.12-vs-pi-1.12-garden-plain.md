## MiPi Bench: no warm turn regression

- **Base:** ea98b32 (ea98b32). **Head:** 2588a01 (2588a01).
- **Case:** garden-plain, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1568.7 KiB → 1570.7 KiB (+2,008 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn. Identical builds were up to 2.6 ms apart on this host (2026-12-31)

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 16.5 (P95 20.5), n=200 | 16.0 (P95 20.5), n=200 | -0.3 [-1.7, +0.4] ms | 5.0 | unchanged |
| warm turn: slowest 5, question to stored answer | 19.5, n=50 | 19.1, n=50 | -0.1 [-1.1, +0.8] ms | 5.0 | unchanged |
| warm turn: question to first model request | 10.6 (P95 12.9), n=200 | 10.4 (P95 13.3), n=200 | -0.2 [-1.3, +0.3] ms | 5.0 | unchanged |
| warm turn: model request bytes * | 37,701 (P95 39,438), n=200 | 37,701 (P95 39,438), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 3,524 (P95 3,541), n=200 | 3,524 (P95 3,541), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| streamed turn: question to first text * | 113.3, n=50 | 113.5, n=50 | +0.5 [-0.3, +1.0] ms | 10.0 | unchanged |
| session check, agent not woken * | 3.6 (P95 9.1), n=200 | 3.6 (P95 9.2), n=200 | -0.1 [-0.5, +0.7] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 676.3, n=10 | 687.5, n=10 | +11.6 [+1.0, +28.5] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 33.1, n=10 | 35.8, n=10 | -1.5 [-6.4, +10.6] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 66.3, n=10 | 65.7, n=10 | -0.5 [-1.3, +0.8] ms | 20.0 | unchanged |
| fresh: first turn * | 58.8, n=10 | 56.6, n=10 | -1.7 [-5.4, -0.5] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 2af325e. Run cc694d49-ae27-4153-97c0-0266dfb9c4d4, 2026-12-31T00:16:12.572Z.
