## MiPi Bench: regressed, and 6 shown metrics got worse

- **Base:** 629c849 (629c849). **Head:** origin/mipi-261-official-mcp-client (38640cd).
- **Case:** plug-large, seed 1, 20 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1779.6 KiB (+208,614 bytes). Exact; never decides.
- **Tolerance:** 6.6 ms for a warm turn. Identical builds were up to 6.6 ms apart on this host (2026-12-31)
- **Got worse, never decides:** warm turn: tool call, first model request to second
- **Got worse, never decides:** warm turn: workerd CPU, this machine's
- **Got worse, never decides:** fresh: workerd CPU to first snapshot, this machine's
- **Got worse, never decides:** fresh: plug's first handshake and tool list
- **Got worse, never decides:** fresh: requests for that
- **Got worse, never decides:** fresh: harness and workerd process start

| Metric | Base median | Head median | Paired change [95.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 49.0 (P95 56.9), n=400 | 56.5 (P95 69.6), n=400 | +6.7 [+5.8, +8.2] ms | 6.6 | withheld |
| warm turn: slowest 5, question to stored answer | 52.5 (P95 59.9), n=100 | 63.7 (P95 73.7), n=100 | +10.8 [+8.6, +12.8] ms | 6.6 | regressed |
| warm turn: question to first model request | 14.6 (P95 17.5), n=400 | 15.1 (P95 20.7), n=400 | +0.5 [-0.2, +1.2] ms | 6.6 | unchanged |
| warm turn: model request bytes * | 90,852 (P95 102,758), n=400 | 90,852 (P95 102,758), n=400 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 8,659 (P95 8,666), n=400 | 8,659 (P95 8,666), n=400 | 0 [0, 0] bytes | 200 | unchanged |
| warm turn: tool call, first model request to second * | 28.9 (P95 34.7), n=400 | 34.8 (P95 46.0), n=400 | +5.4 [+4.5, +5.9] ms | 2.0 | regressed |
| warm turn: requests to the plug * | 1 (P95 1), n=400 | 1 (P95 1), n=400 | 0 [0, 0] count | 0 | unchanged |
| warm turn: workerd CPU, this machine's * | 42.4, n=20 | 50.2, n=20 | +7.4 [+6.6, +9.8] ms | 2.0 | regressed |
| fresh: workerd CPU to first snapshot, this machine's * | 519.5, n=20 | 571.8, n=20 | +50.9 [+35.3, +58.7] ms | 20.0 | regressed |
| fresh: plug's first handshake and tool list * | 29.4, n=20 | 41.0, n=20 | +12.2 [+10.4, +14.3] ms | 5.0 | regressed |
| fresh: requests for that * | 3, n=20 | 4, n=20 | +1 [+1, +1] count | 0 | regressed |
| streamed turn: question to first text * | 150.7 (P95 177.7), n=100 | 156.4 (P95 167.3), n=100 | +5.4 [+2.0, +7.1] ms | 10.0 | unchanged |
| session check, agent not woken * | 3.2 (P95 8.3), n=400 | 3.2 (P95 7.1), n=400 | +0.1 [-0.1, +0.2] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 749.8, n=20 | 831.0, n=20 | +90.2 [+83.6, +101.8] ms | 50.0 | regressed |
| fresh: first request, Worker start * | 35.9, n=20 | 36.4, n=20 | +0.4 [-2.4, +2.0] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 73.5, n=20 | 75.6, n=20 | +1.7 [0.0, +4.7] ms | 20.0 | unchanged |
| fresh: first turn * | 106.1, n=20 | 114.8, n=20 | +7.3 [+3.2, +9.6] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: Cloudflare CPU time (workerd's on this machine is shown on Linux); storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Intel(R) Xeon(R) Processor @ 2.30GHz, 2 cores, linux x64, Node 22.24.0, workerd 1.20261201.1. Harness 0871494. Run 7fa018c7-c313-40aa-9586-d3c37185596f, 2026-12-31T03:29:51.575Z.
