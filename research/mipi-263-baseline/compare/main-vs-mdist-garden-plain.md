## MiPi Bench: no warm turn regression

- **Base:** 629c849 (629c849). **Head:** origin/mdist (8984591).
- **Case:** garden-plain, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1577.6 KiB (+1,757 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn. Identical builds were up to 2.6 ms apart on this host (2026-12-31)

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 17.6 (P95 22.1), n=200 | 17.7 (P95 21.4), n=200 | 0.0 [-1.0, +1.4] ms | 5.0 | unchanged |
| warm turn: slowest 5, question to stored answer | 20.4, n=50 | 20.3, n=50 | 0.0 [-1.3, +1.0] ms | 5.0 | unchanged |
| warm turn: question to first model request | 11.5 (P95 14.0), n=200 | 11.2 (P95 13.9), n=200 | +0.1 [-1.0, +0.5] ms | 5.0 | unchanged |
| warm turn: model request bytes * | 37,517 (P95 39,254), n=200 | 37,517 (P95 39,254), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 3,524 (P95 3,541), n=200 | 3,524 (P95 3,541), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| streamed turn: question to first text * | 114.3, n=50 | 114.6, n=50 | +0.2 [-0.3, +0.7] ms | 10.0 | unchanged |
| session check, agent not woken * | 3.8 (P95 11.5), n=200 | 4.0 (P95 10.3), n=200 | +0.3 [-0.2, +0.8] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 703.6, n=10 | 698.0, n=10 | -4.5 [-15.2, +4.4] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 33.8, n=10 | 33.4, n=10 | -1.2 [-14.7, +9.1] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 68.9, n=10 | 71.5, n=10 | +3.0 [+0.1, +5.0] ms | 20.0 | unchanged |
| fresh: first turn * | 61.1, n=10 | 60.1, n=10 | -1.6 [-3.2, +2.1] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 2af325e. Run 2531004b-6643-420e-9e67-51f3bb096a24, 2026-12-31T00:13:24.600Z.
