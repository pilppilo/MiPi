## MiPi Bench: no warm turn regression

- **Base:** HEAD (2af325e). **Head:** HEAD (2af325e).
- **Case:** garden-plain, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1575.9 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 19.1 (P95 23.3), n=200 | 19.1 (P95 23.7), n=200 | +0.2 [-0.8, +0.9] ms | 5.0 | unchanged |
| warm turn: slowest 5, question to stored answer | 22.0, n=50 | 22.6, n=50 | +0.3 [-0.1, +1.1] ms | 5.0 | unchanged |
| warm turn: question to first model request | 12.4 (P95 14.5), n=200 | 12.5 (P95 15.1), n=200 | +0.2 [-0.8, +0.5] ms | 5.0 | unchanged |
| warm turn: model request bytes * | 37,517 (P95 39,254), n=200 | 37,517 (P95 39,254), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 3,524 (P95 3,541), n=200 | 3,524 (P95 3,541), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| streamed turn: question to first text * | 115.0, n=50 | 115.7, n=50 | +0.4 [-0.2, +1.2] ms | 10.0 | unchanged |
| session check, agent not woken * | 4.4 (P95 10.9), n=200 | 4.6 (P95 14.6), n=200 | +0.1 [-0.3, +0.8] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 720.3, n=10 | 717.2, n=10 | -1.3 [-11.6, +23.3] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 34.0, n=10 | 34.2, n=10 | -0.6 [-8.4, +4.5] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 72.4, n=10 | 73.9, n=10 | +1.3 [-1.4, +5.4] ms | 20.0 | unchanged |
| fresh: first turn * | 62.6, n=10 | 63.0, n=10 | +0.2 [-3.9, +6.3] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 2af325e. Run 3b1c5562-9a94-4294-8e0a-c3bc26c06f77, 2026-12-31T00:06:33.247Z.
