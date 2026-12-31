## MiPi Bench: no warm turn regression

- **Base:** HEAD (2af325e). **Head:** HEAD (2af325e).
- **Case:** garden-tool, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1575.9 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 39.0 (P95 46.0), n=200 | 39.6 (P95 46.4), n=200 | 0.0 [-0.7, +2.0] ms | 5.0 | unchanged |
| warm turn: slowest 5, question to stored answer | 43.9, n=50 | 44.1, n=50 | +0.7 [-0.6, +1.7] ms | 5.0 | unchanged |
| warm turn: question to first model request | 13.3 (P95 16.2), n=200 | 12.9 (P95 16.4), n=200 | -0.3 [-0.9, +0.3] ms | 5.0 | unchanged |
| warm turn: model request bytes * | 82,518 (P95 89,987), n=200 | 82,518 (P95 89,987), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 8,384 (P95 8,391), n=200 | 8,384 (P95 8,391), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| streamed turn: question to first text * | 135.6, n=50 | 136.3, n=50 | +0.6 [-2.1, +2.4] ms | 10.0 | unchanged |
| session check, agent not woken * | 4.6 (P95 10.4), n=200 | 4.7 (P95 9.5), n=200 | +0.3 [-0.3, +0.6] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 706.9, n=10 | 723.0, n=10 | +14.6 [-27.2, +26.2] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 42.3, n=10 | 33.3, n=10 | -4.0 [-20.0, +0.4] ms | 20.0 | withheld |
| fresh: connect to first snapshot, agent start * | 72.4, n=10 | 72.8, n=10 | -0.6 [-4.1, +2.8] ms | 20.0 | unchanged |
| fresh: first turn * | 95.6, n=10 | 94.4, n=10 | -1.3 [-3.9, +3.6] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 2af325e. Run 6974fee9-a90a-4450-bd97-9e06b7459b5a, 2026-12-31T00:08:58.149Z.
