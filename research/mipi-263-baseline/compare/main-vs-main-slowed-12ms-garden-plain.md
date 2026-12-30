## MiPi Bench: regressed

- **Base:** 629c849 (629c849). **Head:** 26780193d888359af2ecc443ce0e677ffcd0e9df (2678019).
- **Case:** garden-plain, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped JavaScript:** 1366.3 KiB → 1366.4 KiB (+148 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn. Identical builds were up to 2.0 ms apart on this host (2026-12-30)

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 19.1 (P95 24.1), n=200 | 32.3 (P95 36.5), n=200 | +13.2 [+12.6, +13.5] ms | 5.0 | regressed |
| warm turn: question to first model request | 12.7 (P95 15.5), n=200 | 24.7 (P95 27.2), n=200 | +12.1 [+11.8, +12.7] ms | 5.0 | regressed |
| warm turn: model request bytes * | 37,517 (P95 39,254), n=200 | 37,517 (P95 39,254), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 3,523 (P95 3,540), n=200 | 3,523 (P95 3,540), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| streamed turn: question to first text * | 115.3, n=50 | 127.2, n=50 | +12.4 [+11.3, +13.0] ms | 10.0 | regressed |
| session check, agent not woken * | 4.6 (P95 12.0), n=200 | 4.5 (P95 11.8), n=200 | 0.0 [-0.4, +0.5] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 735.5, n=10 | 726.0, n=10 | -9.3 [-31.4, +13.6] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 36.6, n=10 | 34.3, n=10 | -2.5 [-6.3, +7.2] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 74.8, n=10 | 73.5, n=10 | -1.0 [-2.1, +0.3] ms | 20.0 | unchanged |
| fresh: first turn * | 63.6, n=10 | 77.1, n=10 | +12.4 [+10.4, +16.1] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 4eee2c3. Run 5e548598-413a-4ea1-8a83-c89533f5d8bd, 2026-12-30T23:21:57.247Z.
