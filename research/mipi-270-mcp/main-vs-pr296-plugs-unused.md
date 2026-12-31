## MiPi Bench: no warm turn regression, but 1 shown metric got worse

- **Base:** 629c849 (629c849). **Head:** origin/mipi-261-official-mcp-client (38640cd).
- **Case:** garden-plain, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1779.6 KiB (+208,614 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn. Identical builds were up to 2.6 ms apart on this host (2026-12-31)
- **Got worse, never decides:** fresh: harness and workerd process start

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 17.3 (P95 21.3), n=200 | 17.6 (P95 21.5), n=200 | +0.6 [-1.1, +1.2] ms | 5.0 | unchanged |
| warm turn: slowest 5, question to stored answer | 20.0, n=50 | 20.4, n=50 | +1.0 [-1.1, +1.7] ms | 5.0 | unchanged |
| warm turn: question to first model request | 11.0 (P95 13.7), n=200 | 11.1 (P95 14.3), n=200 | 0.0 [-0.5, +0.5] ms | 5.0 | unchanged |
| warm turn: model request bytes * | 37,517 (P95 39,254), n=200 | 37,517 (P95 39,254), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 3,524 (P95 3,541), n=200 | 3,524 (P95 3,541), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| streamed turn: question to first text * | 114.0, n=50 | 114.2, n=50 | +0.1 [-0.4, +0.6] ms | 10.0 | unchanged |
| session check, agent not woken * | 3.7 (P95 11.4), n=200 | 3.8 (P95 10.6), n=200 | +0.1 [-0.2, +0.2] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 684.2, n=10 | 752.0, n=10 | +67.4 [+54.3, +92.7] ms | 50.0 | regressed |
| fresh: first request, Worker start * | 34.8, n=10 | 32.9, n=10 | -1.8 [-19.9, +8.1] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 66.7, n=10 | 67.2, n=10 | +0.6 [-2.1, +4.4] ms | 20.0 | unchanged |
| fresh: first turn * | 58.0, n=10 | 57.0, n=10 | -1.2 [-5.6, +0.9] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 773954e. Run 7c27c0c3-dd14-4ef8-adea-dd4181ebe303, 2026-12-31T00:20:19.355Z.
