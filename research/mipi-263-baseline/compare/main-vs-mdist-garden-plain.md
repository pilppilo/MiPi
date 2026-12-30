## MiPi Bench: no regression

- **Base:** 629c849 (629c849). **Head:** origin/mdist (8984591).
- **Case:** garden-plain, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped JavaScript:** 1366.3 KiB → 1368.0 KiB (+1,757 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn. Identical builds were up to 2.0 ms apart on this host (2026-12-30)

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 19.7 (P95 24.0), n=200 | 19.4 (P95 25.5), n=200 | -0.6 [-1.3, +0.1] ms | 5.0 | unchanged |
| warm turn: question to first model request | 13.1 (P95 16.0), n=200 | 12.8 (P95 16.0), n=200 | -0.1 [-0.7, +0.2] ms | 5.0 | unchanged |
| warm turn: model request bytes * | 37,517 (P95 39,254), n=200 | 37,517 (P95 39,254), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 3,523 (P95 3,540), n=200 | 3,523 (P95 3,540), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| streamed turn: question to first text * | 116.0, n=50 | 115.5, n=50 | -0.4 [-1.1, +0.5] ms | 10.0 | unchanged |
| session check, agent not woken * | 4.8 (P95 12.2), n=200 | 5.0 (P95 12.3), n=200 | +0.2 [-0.3, +0.4] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 728.8, n=10 | 734.1, n=10 | +1.2 [-9.8, +21.0] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 36.2, n=10 | 35.4, n=10 | -0.6 [-13.8, +7.5] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 72.8, n=10 | 76.6, n=10 | +4.0 [-0.6, +5.4] ms | 20.0 | unchanged |
| fresh: first turn * | 63.8, n=10 | 64.4, n=10 | +2.4 [-0.8, +4.9] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 11cd031. Run 95b95a19-a47d-4005-b528-c3fd300d6c7e, 2026-12-30T23:08:59.917Z.
