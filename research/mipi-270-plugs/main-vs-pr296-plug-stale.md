## MiPi Bench: withheld, and 5 shown metrics got worse

- **Base:** 629c849 (629c849). **Head:** origin/mipi-261-official-mcp-client (38640cd).
- **Case:** plug-stale, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1779.6 KiB (+208,614 bytes). Exact; never decides.
- **Tolerance:** 6.6 ms for a warm turn. Identical builds were up to 6.6 ms apart on this host (2026-12-31)
- **Got worse, never decides:** warm turn: tool call, first model request to second
- **Got worse, never decides:** warm turn: requests to the plug
- **Got worse, never decides:** fresh: workerd CPU to first snapshot, this machine's
- **Got worse, never decides:** fresh: requests for that
- **Got worse, never decides:** fresh: harness and workerd process start

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 50.9 (P95 60.8), n=200 | 57.9 (P95 71.8), n=200 | +5.6 [+1.5, +10.5] ms | 6.6 | withheld |
| warm turn: slowest 5, question to stored answer | 55.1, n=50 | 64.4, n=50 | +7.5 [+1.4, +17.2] ms | 6.6 | withheld |
| warm turn: question to first model request | 15.6 (P95 19.0), n=200 | 16.7 (P95 22.0), n=200 | +1.2 [-0.4, +2.1] ms | 6.6 | unchanged |
| warm turn: model request bytes * | 90,852 (P95 102,758), n=200 | 90,852 (P95 102,758), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 8,659 (P95 8,666), n=200 | 8,659 (P95 8,666), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| warm turn: tool call, first model request to second * | 29.0 (P95 36.1), n=200 | 34.7 (P95 44.6), n=200 | +5.2 [+2.4, +8.1] ms | 2.0 | regressed |
| warm turn: requests to the plug * | 4 (P95 4), n=200 | 5 (P95 5), n=200 | +1 [+1, +1] count | 0 | regressed |
| warm turn: workerd CPU, this machine's * | 44.9, n=10 | 51.4, n=10 | +4.9 [+1.4, +10.7] ms | 2.0 | withheld |
| fresh: workerd CPU to first snapshot, this machine's * | 563.3, n=10 | 630.7, n=10 | +65.4 [+25.2, +106.5] ms | 20.0 | regressed |
| fresh: plug's first handshake and tool list * | 30.7, n=10 | 40.8, n=10 | +9.4 [-5.2, +27.2] ms | 5.0 | withheld |
| fresh: requests for that * | 3, n=10 | 4, n=10 | +1 [+1, +1] count | 0 | regressed |
| streamed turn: question to first text * | 153.1, n=50 | 158.4, n=50 | +5.2 [+0.1, +9.9] ms | 10.0 | unchanged |
| session check, agent not woken * | 3.3 (P95 8.2), n=200 | 3.3 (P95 5.9), n=200 | 0.0 [-0.3, +0.5] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 803.4, n=10 | 893.3, n=10 | +108.2 [+65.4, +170.8] ms | 50.0 | regressed |
| fresh: first request, Worker start * | 42.3, n=10 | 36.3, n=10 | -8.5 [-17.8, +19.7] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 80.1, n=10 | 86.5, n=10 | +4.6 [-3.4, +21.7] ms | 20.0 | withheld |
| fresh: first turn * | 116.8, n=10 | 128.6, n=10 | +12.6 [+3.4, +16.3] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: Cloudflare CPU time (workerd's on this machine is shown on Linux); storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Intel(R) Xeon(R) Processor @ 2.30GHz, 2 cores, linux x64, Node 22.24.0, workerd 1.20261201.1. Harness 0871494. Run 52b51c3e-137d-430e-8d36-1227656d846d, 2026-12-31T03:19:35.590Z.
