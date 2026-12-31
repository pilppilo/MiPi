## MiPi Bench: withheld, and 6 shown metrics got worse

- **Base:** 629c849 (629c849). **Head:** origin/mipi-261-official-mcp-client (38640cd).
- **Case:** plug-stale, seed 1, 20 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1779.6 KiB (+208,614 bytes). Exact; never decides.
- **Tolerance:** 6.6 ms for a warm turn. Identical builds were up to 6.6 ms apart on this host (2026-12-31)
- **Got worse, never decides:** warm turn: tool call, first model request to second
- **Got worse, never decides:** warm turn: requests to the plug
- **Got worse, never decides:** warm turn: workerd CPU, this machine's
- **Got worse, never decides:** fresh: plug's first handshake and tool list
- **Got worse, never decides:** fresh: requests for that
- **Got worse, never decides:** fresh: harness and workerd process start

| Metric | Base median | Head median | Paired change [95.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 50.3 (P95 58.0), n=400 | 54.3 (P95 63.1), n=400 | +3.8 [+2.8, +6.2] ms | 6.6 | unchanged |
| warm turn: slowest 5, question to stored answer | 55.1 (P95 59.8), n=100 | 59.1 (P95 68.0), n=100 | +4.4 [+1.5, +7.3] ms | 6.6 | withheld |
| warm turn: question to first model request | 15.3 (P95 18.7), n=400 | 15.7 (P95 19.9), n=400 | +0.2 [-0.4, +1.0] ms | 6.6 | unchanged |
| warm turn: model request bytes * | 90,852 (P95 102,758), n=400 | 90,852 (P95 102,758), n=400 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 8,659 (P95 8,666), n=400 | 8,659 (P95 8,666), n=400 | 0 [0, 0] bytes | 200 | unchanged |
| warm turn: tool call, first model request to second * | 28.8 (P95 34.2), n=400 | 33.0 (P95 38.4), n=400 | +3.5 [+2.9, +5.2] ms | 2.0 | regressed |
| warm turn: requests to the plug * | 4 (P95 4), n=400 | 5 (P95 5), n=400 | +1 [+1, +1] count | 0 | regressed |
| warm turn: workerd CPU, this machine's * | 44.7, n=20 | 48.0, n=20 | +3.7 [+2.0, +5.4] ms | 2.0 | regressed |
| fresh: workerd CPU to first snapshot, this machine's * | 566.4, n=20 | 612.9, n=20 | +44.0 [+7.7, +63.0] ms | 20.0 | withheld |
| fresh: plug's first handshake and tool list * | 35.6, n=20 | 41.1, n=20 | +9.2 [+5.2, +13.3] ms | 5.0 | regressed |
| fresh: requests for that * | 3, n=20 | 4, n=20 | +1 [+1, +1] count | 0 | regressed |
| streamed turn: question to first text * | 152.6 (P95 163.8), n=100 | 157.8 (P95 188.4), n=100 | +4.8 [+3.4, +7.8] ms | 10.0 | unchanged |
| session check, agent not woken * | 3.3 (P95 8.0), n=400 | 3.3 (P95 6.5), n=400 | 0.0 [-0.2, +0.3] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 798.8, n=20 | 884.9, n=20 | +81.3 [+63.4, +117.1] ms | 50.0 | regressed |
| fresh: first request, Worker start * | 38.0, n=20 | 37.8, n=20 | +0.3 [-2.1, +1.6] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 80.3, n=20 | 81.0, n=20 | +0.8 [-2.2, +3.1] ms | 20.0 | unchanged |
| fresh: first turn * | 112.3, n=20 | 122.1, n=20 | +12.2 [+4.6, +14.3] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: Cloudflare CPU time (workerd's on this machine is shown on Linux); storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Intel(R) Xeon(R) Processor @ 2.30GHz, 2 cores, linux x64, Node 22.24.0, workerd 1.20261201.1. Harness 0871494. Run fde53078-0d10-4b5d-a51a-c2e734520381, 2026-12-31T03:26:37.634Z.
