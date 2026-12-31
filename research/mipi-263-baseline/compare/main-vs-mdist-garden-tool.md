## MiPi Bench: no warm turn regression

- **Base:** 629c849 (629c849). **Head:** origin/mdist (8984591).
- **Case:** garden-tool, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1577.6 KiB (+1,757 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn. Identical builds were up to 2.6 ms apart on this host (2026-12-31)

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 33.3 (P95 38.7), n=200 | 33.0 (P95 38.3), n=200 | -0.2 [-0.7, +2.2] ms | 5.0 | unchanged |
| warm turn: slowest 5, question to stored answer | 36.5, n=50 | 36.7, n=50 | +0.6 [-1.9, +1.7] ms | 5.0 | unchanged |
| warm turn: question to first model request | 11.2 (P95 14.1), n=200 | 11.1 (P95 13.9), n=200 | -0.2 [-0.8, +0.6] ms | 5.0 | unchanged |
| warm turn: model request bytes * | 82,518 (P95 89,987), n=200 | 82,518 (P95 89,987), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 8,384 (P95 8,391), n=200 | 8,384 (P95 8,391), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| streamed turn: question to first text * | 131.0, n=50 | 130.3, n=50 | -0.3 [-2.4, +1.1] ms | 10.0 | unchanged |
| session check, agent not woken * | 3.5 (P95 9.3), n=200 | 3.5 (P95 8.7), n=200 | 0.0 [-0.2, +0.3] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 677.0, n=10 | 681.1, n=10 | +0.3 [-18.6, +16.5] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 35.3, n=10 | 33.6, n=10 | -1.4 [-6.0, +2.5] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 65.4, n=10 | 68.1, n=10 | +2.6 [+1.5, +5.9] ms | 20.0 | unchanged |
| fresh: first turn * | 83.8, n=10 | 84.5, n=10 | +1.0 [-4.9, +4.2] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 2af325e. Run 6d4a8c28-278a-4d21-a495-1f0883c930ce, 2026-12-31T00:14:35.672Z.
