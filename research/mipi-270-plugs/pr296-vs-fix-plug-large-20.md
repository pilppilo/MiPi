## MiPi Bench: no warm turn regression

- **Base:** 38640cd (38640cd). **Head:** mipi-261-large-answers (2ab8fbd).
- **Case:** plug-large, seed 1, 20 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1779.6 KiB → 1779.8 KiB (+148 bytes). Exact; never decides.
- **Tolerance:** 6.6 ms for a warm turn. Identical builds were up to 6.6 ms apart on this host (2026-12-31)

| Metric | Base median | Head median | Paired change [95.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 45.1 (P95 52.5), n=400 | 41.9 (P95 49.1), n=400 | -3.4 [-3.9, -2.8] ms | 6.6 | unchanged |
| warm turn: slowest 5, question to stored answer | 50.5 (P95 54.7), n=100 | 47.0 (P95 51.5), n=100 | -3.9 [-4.3, -3.3] ms | 6.6 | unchanged |
| warm turn: question to first model request | 12.3 (P95 16.2), n=400 | 12.3 (P95 17.0), n=400 | -0.1 [-0.4, +0.1] ms | 6.6 | unchanged |
| warm turn: model request bytes * | 90,852 (P95 102,758), n=400 | 90,852 (P95 102,758), n=400 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 8,659 (P95 8,666), n=400 | 8,659 (P95 8,666), n=400 | 0 [0, 0] bytes | 200 | unchanged |
| warm turn: tool call, first model request to second * | 27.4 (P95 35.1), n=400 | 24.5 (P95 30.9), n=400 | -2.8 [-3.1, -2.5] ms | 2.0 | improved |
| warm turn: requests to the plug * | 1 (P95 1), n=400 | 1 (P95 1), n=400 | 0 [0, 0] count | 0 | unchanged |
| warm turn: workerd CPU, this machine's * | 41.0, n=20 | 37.2, n=20 | -3.6 [-4.1, -3.0] ms | 2.0 | improved |
| fresh: workerd CPU to first snapshot, this machine's * | 492.5, n=20 | 497.3, n=20 | +2.3 [-6.4, +7.8] ms | 20.0 | unchanged |
| fresh: plug's first handshake and tool list * | 34.5, n=20 | 35.2, n=20 | +0.3 [-0.9, +2.9] ms | 5.0 | unchanged |
| fresh: requests for that * | 4, n=20 | 4, n=20 | 0 [0, 0] count | 0 | unchanged |
| streamed turn: question to first text * | 145.7 (P95 154.3), n=100 | 141.7 (P95 149.5), n=100 | -3.7 [-4.2, -2.6] ms | 10.0 | unchanged |
| session check, agent not woken * | 2.7 (P95 4.5), n=400 | 2.7 (P95 4.7), n=400 | 0.0 [-0.2, +0.1] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 714.7, n=20 | 717.1, n=20 | +8.7 [-11.8, +22.7] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 32.5, n=20 | 33.2, n=20 | +0.9 [-2.7, +4.3] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 65.6, n=20 | 66.6, n=20 | +1.1 [-0.5, +3.0] ms | 20.0 | unchanged |
| fresh: first turn * | 94.9, n=20 | 92.9, n=20 | -2.5 [-4.5, +0.8] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: Cloudflare CPU time (workerd's on this machine is shown on Linux); storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Intel(R) Xeon(R) Processor @ 2.30GHz, 2 cores, linux x64, Node 22.24.0, workerd 1.20261201.1. Harness d3a58f7. Run e98c2a2a-547a-4497-b5b8-7f74146b07a1, 2026-12-31T03:48:07.949Z.
