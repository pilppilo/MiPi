## MiPi Bench: no regression

- **Base:** 629c849 (629c849). **Head:** origin/mdist (8984591).
- **Case:** garden-tool, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped JavaScript:** 1366.3 KiB → 1368.0 KiB (+1,757 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn. Identical builds were up to 2.0 ms apart on this host (2026-12-30)

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 37.3 (P95 43.1), n=200 | 37.6 (P95 44.9), n=200 | 0.0 [-0.9, +3.2] ms | 5.0 | unchanged |
| warm turn: question to first model request | 12.9 (P95 15.0), n=200 | 13.1 (P95 16.1), n=200 | +0.3 [-0.1, +0.5] ms | 5.0 | unchanged |
| warm turn: model request bytes * | 82,518 (P95 89,987), n=200 | 82,518 (P95 89,987), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 8,383 (P95 8,390), n=200 | 8,383 (P95 8,390), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| streamed turn: question to first text * | 134.3, n=50 | 134.0, n=50 | +0.5 [-1.9, +1.8] ms | 10.0 | unchanged |
| session check, agent not woken * | 4.4 (P95 9.3), n=200 | 4.5 (P95 11.7), n=200 | -0.1 [-0.4, +0.9] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 717.1, n=10 | 723.6, n=10 | +3.0 [-14.6, +20.5] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 34.3, n=10 | 39.7, n=10 | +3.4 [-4.4, +15.3] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 71.9, n=10 | 73.7, n=10 | +1.1 [-0.3, +4.5] ms | 20.0 | unchanged |
| fresh: first turn * | 92.1, n=10 | 93.6, n=10 | +1.3 [-3.6, +5.9] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 11cd031. Run 56d3ead4-9195-4428-bdee-01c3b3470055, 2026-12-30T23:11:50.514Z.
