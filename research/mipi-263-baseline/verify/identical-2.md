## MiPi Bench: no regression

- **Base:** HEAD (11cd031). **Head:** HEAD (11cd031).
- **Case:** garden-plain, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped JavaScript:** 1366.3 KiB → 1366.3 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Note:** Both arms are the same program.

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 20.2 (P95 24.3), n=200 | 20.2 (P95 25.0), n=200 | -0.3 [-1.1, +0.5] ms | 5.0 | unchanged |
| warm turn: question to first model request | 13.3 (P95 15.2), n=200 | 13.1 (P95 15.8), n=200 | -0.1 [-0.6, +0.4] ms | 5.0 | unchanged |
| warm turn: model request bytes * | 37,517 (P95 39,254), n=200 | 37,517 (P95 39,254), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 3,523 (P95 3,540), n=200 | 3,523 (P95 3,540), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| streamed turn: question to first text * | 116.3, n=50 | 116.4, n=50 | +0.3 [-1.2, +1.5] ms | 10.0 | unchanged |
| session check, agent not woken * | 4.8 (P95 12.3), n=200 | 4.7 (P95 12.4), n=200 | 0.0 [-0.2, +0.5] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 747.5, n=10 | 734.3, n=10 | -15.8 [-22.1, -5.0] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 37.8, n=10 | 38.9, n=10 | +2.1 [-9.2, +12.3] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 76.4, n=10 | 76.5, n=10 | -0.8 [-2.4, +2.2] ms | 20.0 | unchanged |
| fresh: first turn * | 64.4, n=10 | 64.5, n=10 | -0.1 [-3.1, +4.6] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 11cd031. Run 6386eac1-910e-4e30-b736-c6fb68469d57, 2026-12-30T23:02:49.750Z.
