## MiPi Bench: no warm turn regression, but 1 shown metric got worse

- **Base:** 629c849 (629c849). **Head:** origin/mipi-261-official-mcp-client (38640cd).
- **Case:** garden-plain, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1779.6 KiB (+208,614 bytes). Exact; never decides.
- **Tolerance:** 6.6 ms for a warm turn. Identical builds were up to 6.6 ms apart on this host (2026-12-31)
- **Got worse, never decides:** fresh: workerd CPU to first snapshot, this machine's

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 21.1 (P95 27.4), n=200 | 21.9 (P95 27.9), n=200 | +1.1 [-1.3, +3.0] ms | 6.6 | unchanged |
| warm turn: slowest 5, question to stored answer | 24.8, n=50 | 25.6, n=50 | +1.1 [-2.7, +3.9] ms | 6.6 | unchanged |
| warm turn: question to first model request | 14.0 (P95 17.2), n=200 | 14.1 (P95 18.6), n=200 | +0.2 [-1.1, +1.6] ms | 6.6 | unchanged |
| warm turn: model request bytes * | 37,517 (P95 39,254), n=200 | 37,517 (P95 39,254), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 3,524 (P95 3,541), n=200 | 3,524 (P95 3,541), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| warm turn: workerd CPU, this machine's * | 19.6, n=10 | 19.6, n=10 | +0.2 [-0.9, +3.2] ms | 2.0 | withheld |
| fresh: workerd CPU to first snapshot, this machine's * | 579.6, n=10 | 639.2, n=10 | +57.5 [+26.1, +78.6] ms | 20.0 | regressed |
| streamed turn: question to first text * | 119.9, n=50 | 119.7, n=50 | -0.6 [-1.3, +3.5] ms | 10.0 | unchanged |
| session check, agent not woken * | 4.9 (P95 11.6), n=200 | 4.5 (P95 12.4), n=200 | +0.1 [-1.0, +0.8] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 811.3, n=10 | 910.5, n=10 | +100.2 [+28.8, +120.1] ms | 50.0 | withheld |
| fresh: first request, Worker start * | 39.2, n=10 | 37.6, n=10 | -0.8 [-16.3, +8.3] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 83.0, n=10 | 87.4, n=10 | +4.6 [-5.3, +13.4] ms | 20.0 | unchanged |
| fresh: first turn * | 74.6, n=10 | 72.3, n=10 | -0.6 [-7.2, +5.1] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: Cloudflare CPU time (workerd's on this machine is shown on Linux); storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Intel(R) Xeon(R) Processor @ 2.30GHz, 2 cores, linux x64, Node 22.24.0, workerd 1.20261201.1. Harness 0871494. Run cafb5110-ae8d-4bfc-860a-5bfebfeb36b7, 2026-12-31T03:22:53.361Z.
