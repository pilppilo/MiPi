## MiPi Bench: regressed, but 1 shown metric got worse

- **Base:** 629c849 (629c849). **Head:** 26780193d888359af2ecc443ce0e677ffcd0e9df (2678019).
- **Case:** garden-plain, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1576.0 KiB (+148 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn. Identical builds were up to 2.6 ms apart on this host (2026-12-31)
- **Got worse, never decides:** streamed turn: question to first text

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 15.8 (P95 20.0), n=200 | 28.5 (P95 32.5), n=200 | +12.6 [+12.1, +13.5] ms | 5.0 | regressed |
| warm turn: slowest 5, question to stored answer | 18.3, n=50 | 30.8, n=50 | +12.7 [+10.5, +14.9] ms | 5.0 | regressed |
| warm turn: question to first model request | 10.1 (P95 12.6), n=200 | 22.2 (P95 24.7), n=200 | +12.0 [+11.5, +12.5] ms | 5.0 | regressed |
| warm turn: model request bytes * | 37,517 (P95 39,254), n=200 | 37,517 (P95 39,254), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 3,524 (P95 3,541), n=200 | 3,524 (P95 3,541), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| streamed turn: question to first text * | 113.0, n=50 | 126.0, n=50 | +12.9 [+11.9, +14.4] ms | 10.0 | regressed |
| session check, agent not woken * | 3.4 (P95 9.0), n=200 | 3.4 (P95 12.0), n=200 | +0.1 [-0.2, +0.4] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 674.0, n=10 | 676.7, n=10 | -3.5 [-10.8, +9.4] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 35.5, n=10 | 32.6, n=10 | -1.1 [-5.9, +6.2] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 64.0, n=10 | 65.7, n=10 | +1.9 [-1.2, +3.4] ms | 20.0 | unchanged |
| fresh: first turn * | 55.4, n=10 | 69.4, n=10 | +13.5 [+11.8, +16.1] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 2af325e. Run c7cae47b-1f4e-428e-8bf1-03ebe77c5e3c, 2026-12-31T00:17:30.213Z.
