## MiPi Bench: no warm turn regression, but 5 shown metrics got worse

- **Base:** 629c849 (629c849). **Head:** mipi-261-large-answers (2ab8fbd).
- **Case:** plug-large, seed 1, 20 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1779.8 KiB (+208,762 bytes). Exact; never decides.
- **Tolerance:** 6.6 ms for a warm turn. Identical builds were up to 6.6 ms apart on this host (2026-12-31)
- **Got worse, never decides:** warm turn: workerd CPU, this machine's
- **Got worse, never decides:** fresh: workerd CPU to first snapshot, this machine's
- **Got worse, never decides:** fresh: plug's first handshake and tool list
- **Got worse, never decides:** fresh: requests for that
- **Got worse, never decides:** fresh: harness and workerd process start

| Metric | Base median | Head median | Paired change [95.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 39.7 (P95 43.6), n=400 | 41.4 (P95 49.5), n=400 | +1.9 [+1.1, +2.5] ms | 6.6 | unchanged |
| warm turn: slowest 5, question to stored answer | 42.2 (P95 45.2), n=100 | 46.6 (P95 51.6), n=100 | +4.8 [+3.7, +5.4] ms | 6.6 | unchanged |
| warm turn: question to first model request | 12.0 (P95 13.9), n=400 | 12.2 (P95 15.8), n=400 | +0.3 [0.0, +0.6] ms | 6.6 | unchanged |
| warm turn: model request bytes * | 90,852 (P95 102,758), n=400 | 90,852 (P95 102,758), n=400 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 8,659 (P95 8,666), n=400 | 8,659 (P95 8,666), n=400 | 0 [0, 0] bytes | 200 | unchanged |
| warm turn: tool call, first model request to second * | 23.2 (P95 26.8), n=400 | 24.2 (P95 31.7), n=400 | +0.9 [+0.6, +1.5] ms | 2.0 | unchanged |
| warm turn: requests to the plug * | 1 (P95 1), n=400 | 1 (P95 1), n=400 | 0 [0, 0] count | 0 | unchanged |
| warm turn: workerd CPU, this machine's * | 34.3, n=20 | 37.2, n=20 | +2.9 [+2.4, +3.3] ms | 2.0 | regressed |
| fresh: workerd CPU to first snapshot, this machine's * | 450.4, n=20 | 488.5, n=20 | +37.2 [+34.1, +45.6] ms | 20.0 | regressed |
| fresh: plug's first handshake and tool list * | 24.5, n=20 | 34.4, n=20 | +9.6 [+8.0, +11.6] ms | 5.0 | regressed |
| fresh: requests for that * | 3, n=20 | 4, n=20 | +1 [+1, +1] count | 0 | regressed |
| streamed turn: question to first text * | 142.0 (P95 162.3), n=100 | 141.5 (P95 147.8), n=100 | -0.6 [-1.4, -0.2] ms | 10.0 | unchanged |
| session check, agent not woken * | 2.7 (P95 4.7), n=400 | 2.6 (P95 4.5), n=400 | 0.0 [-0.1, +0.1] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 632.3, n=20 | 715.5, n=20 | +82.2 [+68.6, +92.9] ms | 50.0 | regressed |
| fresh: first request, Worker start * | 30.6, n=20 | 31.5, n=20 | +0.9 [-5.9, +3.7] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 64.5, n=20 | 64.4, n=20 | +1.0 [-2.0, +2.7] ms | 20.0 | unchanged |
| fresh: first turn * | 88.8, n=20 | 91.3, n=20 | +3.9 [-0.6, +5.3] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: Cloudflare CPU time (workerd's on this machine is shown on Linux); storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Intel(R) Xeon(R) Processor @ 2.30GHz, 2 cores, linux x64, Node 22.24.0, workerd 1.20261201.1. Harness d3a58f7. Run 1aed552d-bc6a-42c2-bedc-c43256756b6d, 2026-12-31T03:50:57.666Z.
