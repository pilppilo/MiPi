## MiPi Bench: no regression

- **Base:** ea98b32ab3a32c92cea42569ad10f3193955256f (ea98b32). **Head:** 2588a01 (2588a01).
- **Case:** garden-plain, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped JavaScript:** 1359.1 KiB → 1361.1 KiB (+2,008 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn. Identical builds were up to 2.0 ms apart on this host (2026-12-30)

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 18.6 (P95 23.5), n=200 | 18.5 (P95 24.1), n=200 | -0.1 [-0.7, +0.3] ms | 5.0 | unchanged |
| warm turn: question to first model request | 12.4 (P95 15.5), n=200 | 12.3 (P95 15.3), n=200 | -0.1 [-0.4, +0.2] ms | 5.0 | unchanged |
| warm turn: model request bytes * | 37,701 (P95 39,438), n=200 | 37,701 (P95 39,438), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 3,523 (P95 3,540), n=200 | 3,523 (P95 3,540), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| streamed turn: question to first text * | 115.1, n=50 | 114.8, n=50 | 0.0 [-1.3, +0.9] ms | 10.0 | unchanged |
| session check, agent not woken * | 4.5 (P95 10.5), n=200 | 4.6 (P95 10.5), n=200 | 0.0 [-0.2, +0.4] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 713.8, n=10 | 718.9, n=10 | +1.3 [-14.8, +22.7] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 37.4, n=10 | 36.3, n=10 | -1.1 [-7.0, +7.4] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 71.8, n=10 | 71.5, n=10 | +0.6 [-1.2, +1.8] ms | 20.0 | unchanged |
| fresh: first turn * | 61.5, n=10 | 62.2, n=10 | -0.2 [-3.7, +5.4] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 11cd031. Run ca1da3eb-ac85-484b-afa8-3b9d23364633, 2026-12-30T23:10:37.813Z.
