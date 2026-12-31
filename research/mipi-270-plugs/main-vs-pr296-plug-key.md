## MiPi Bench: withheld, and 2 shown metrics got worse

- **Base:** 629c849 (629c849). **Head:** origin/mipi-261-official-mcp-client (38640cd).
- **Case:** plug-key, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1779.6 KiB (+208,614 bytes). Exact; never decides.
- **Tolerance:** 6.6 ms for a warm turn. Identical builds were up to 6.6 ms apart on this host (2026-12-31)
- **Got worse, never decides:** fresh: plug's first handshake and tool list
- **Got worse, never decides:** fresh: requests for that

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 52.6 (P95 63.7), n=200 | 53.4 (P95 68.4), n=200 | +1.2 [-4.0, +4.8] ms | 6.6 | unchanged |
| warm turn: slowest 5, question to stored answer | 59.3, n=50 | 62.4, n=50 | +6.7 [-2.0, +8.1] ms | 6.6 | withheld |
| warm turn: question to first model request | 16.2 (P95 21.6), n=200 | 16.3 (P95 21.8), n=200 | +0.1 [-1.0, +1.0] ms | 6.6 | unchanged |
| warm turn: model request bytes * | 90,852 (P95 102,758), n=200 | 90,852 (P95 102,758), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 8,659 (P95 8,666), n=200 | 8,660 (P95 8,666), n=200 | +1 [0, +1] bytes | 200 | unchanged |
| warm turn: tool call, first model request to second * | 28.3 (P95 35.1), n=200 | 29.4 (P95 39.1), n=200 | +1.6 [-1.9, +3.7] ms | 2.0 | withheld |
| warm turn: requests to the plug * | 1 (P95 1), n=200 | 1 (P95 1), n=200 | 0 [0, 0] count | 0 | unchanged |
| warm turn: workerd CPU, this machine's * | 49.0, n=10 | 50.7, n=10 | +2.6 [-2.0, +4.7] ms | 2.0 | withheld |
| fresh: workerd CPU to first snapshot, this machine's * | 631.7, n=10 | 661.4, n=10 | +45.8 [-86.6, +90.0] ms | 20.0 | withheld |
| fresh: plug's first handshake and tool list * | 43.9, n=10 | 58.6, n=10 | +14.2 [+5.6, +15.7] ms | 5.0 | regressed |
| fresh: requests for that * | 3, n=10 | 4, n=10 | +1 [+1, +1] count | 0 | regressed |
| streamed turn: question to first text * | 151.9, n=50 | 152.6, n=50 | +0.2 [-6.8, +8.9] ms | 10.0 | unchanged |
| session check, agent not woken * | 4.3 (P95 7.9), n=200 | 3.8 (P95 6.2), n=200 | -0.4 [-1.1, +0.2] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 861.9, n=10 | 967.4, n=10 | +102.6 [-35.8, +191.3] ms | 50.0 | withheld |
| fresh: first request, Worker start * | 38.6, n=10 | 38.3, n=10 | +3.0 [-5.6, +17.1] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 84.8, n=10 | 87.6, n=10 | +0.3 [-14.3, +7.4] ms | 20.0 | unchanged |
| fresh: first turn * | 118.5, n=10 | 123.0, n=10 | +8.1 [-1.3, +21.3] ms | 20.0 | withheld |

\* Shown, never decides.

Not measured: Cloudflare CPU time (workerd's on this machine is shown on Linux); storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Intel(R) Xeon(R) Processor @ 2.30GHz, 2 cores, linux x64, Node 22.24.0, workerd 1.20261201.1. Harness 0871494. Run 2e437dfc-00e2-4a24-ab10-eeadd468fced, 2026-12-31T03:17:53.090Z.
