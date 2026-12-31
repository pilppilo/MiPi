## MiPi Bench: withheld, and 4 shown metrics got worse

- **Base:** 629c849 (629c849). **Head:** origin/mipi-261-official-mcp-client (38640cd).
- **Case:** plug-large, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1779.6 KiB (+208,614 bytes). Exact; never decides.
- **Tolerance:** 6.6 ms for a warm turn. Identical builds were up to 6.6 ms apart on this host (2026-12-31)
- **Got worse, never decides:** warm turn: tool call, first model request to second
- **Got worse, never decides:** warm turn: workerd CPU, this machine's
- **Got worse, never decides:** fresh: plug's first handshake and tool list
- **Got worse, never decides:** fresh: requests for that

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 51.8 (P95 62.7), n=200 | 57.4 (P95 70.2), n=200 | +5.6 [+2.2, +11.3] ms | 6.6 | withheld |
| warm turn: slowest 5, question to stored answer | 55.1, n=50 | 65.8, n=50 | +9.3 [+3.7, +12.0] ms | 6.6 | withheld |
| warm turn: question to first model request | 15.4 (P95 19.1), n=200 | 15.6 (P95 20.7), n=200 | +0.1 [-0.5, +1.4] ms | 6.6 | unchanged |
| warm turn: model request bytes * | 90,852 (P95 102,758), n=200 | 90,852 (P95 102,758), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 8,659 (P95 8,666), n=200 | 8,659 (P95 8,666), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| warm turn: tool call, first model request to second * | 30.4 (P95 38.8), n=200 | 35.4 (P95 46.3), n=200 | +4.8 [+2.2, +7.6] ms | 2.0 | regressed |
| warm turn: requests to the plug * | 1 (P95 1), n=200 | 1 (P95 1), n=200 | 0 [0, 0] count | 0 | unchanged |
| warm turn: workerd CPU, this machine's * | 44.2, n=10 | 51.3, n=10 | +7.0 [+4.9, +11.4] ms | 2.0 | regressed |
| fresh: workerd CPU to first snapshot, this machine's * | 535.7, n=10 | 571.6, n=10 | +37.1 [+10.8, +44.7] ms | 20.0 | withheld |
| fresh: plug's first handshake and tool list * | 31.2, n=10 | 45.0, n=10 | +15.3 [+9.2, +30.1] ms | 5.0 | regressed |
| fresh: requests for that * | 3, n=10 | 4, n=10 | +1 [+1, +1] count | 0 | regressed |
| streamed turn: question to first text * | 153.1, n=50 | 156.9, n=50 | +3.2 [-0.7, +6.7] ms | 10.0 | unchanged |
| session check, agent not woken * | 3.4 (P95 7.4), n=200 | 3.5 (P95 6.5), n=200 | 0.0 [-0.3, +0.4] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 756.0, n=10 | 841.8, n=10 | +84.3 [+20.5, +112.1] ms | 50.0 | withheld |
| fresh: first request, Worker start * | 38.1, n=10 | 33.2, n=10 | -3.8 [-7.3, +0.8] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 77.2, n=10 | 77.0, n=10 | +0.2 [-2.4, +3.6] ms | 20.0 | unchanged |
| fresh: first turn * | 114.9, n=10 | 112.0, n=10 | -0.7 [-11.4, +14.7] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: Cloudflare CPU time (workerd's on this machine is shown on Linux); storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Intel(R) Xeon(R) Processor @ 2.30GHz, 2 cores, linux x64, Node 22.24.0, workerd 1.20261201.1. Harness 0871494. Run 429fe9e9-8f1f-410e-8230-47aa1281974c, 2026-12-31T03:21:15.246Z.
