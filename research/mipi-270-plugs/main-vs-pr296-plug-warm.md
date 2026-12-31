## MiPi Bench: no warm turn regression, but 4 shown metrics got worse

- **Base:** 629c849 (629c849). **Head:** origin/mipi-261-official-mcp-client (38640cd).
- **Case:** plug-warm, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1779.6 KiB (+208,614 bytes). Exact; never decides.
- **Tolerance:** 6.6 ms for a warm turn. Identical builds were up to 6.6 ms apart on this host (2026-12-31)
- **Got worse, never decides:** fresh: workerd CPU to first snapshot, this machine's
- **Got worse, never decides:** fresh: plug's first handshake and tool list
- **Got worse, never decides:** fresh: requests for that
- **Got worse, never decides:** fresh: harness and workerd process start

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 50.4 (P95 61.5), n=200 | 50.8 (P95 62.4), n=200 | +0.4 [-1.1, +2.1] ms | 6.6 | unchanged |
| warm turn: slowest 5, question to stored answer | 56.5, n=50 | 56.6, n=50 | -0.9 [-4.2, +3.7] ms | 6.6 | unchanged |
| warm turn: question to first model request | 16.9 (P95 22.1), n=200 | 16.8 (P95 22.3), n=200 | +0.1 [-0.5, +1.0] ms | 6.6 | unchanged |
| warm turn: model request bytes * | 90,852 (P95 102,758), n=200 | 90,852 (P95 102,758), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 8,659 (P95 8,666), n=200 | 8,659 (P95 8,666), n=200 | 0 [0, +1] bytes | 200 | unchanged |
| warm turn: tool call, first model request to second * | 26.8 (P95 33.3), n=200 | 27.9 (P95 35.5), n=200 | +1.2 [-0.5, +2.3] ms | 2.0 | withheld |
| warm turn: requests to the plug * | 1 (P95 1), n=200 | 1 (P95 1), n=200 | 0 [0, 0] count | 0 | unchanged |
| warm turn: workerd CPU, this machine's * | 46.6, n=10 | 47.0, n=10 | +0.5 [-0.1, +4.5] ms | 2.0 | withheld |
| fresh: workerd CPU to first snapshot, this machine's * | 613.4, n=10 | 670.9, n=10 | +79.1 [+23.2, +106.6] ms | 20.0 | regressed |
| fresh: plug's first handshake and tool list * | 37.2, n=10 | 53.9, n=10 | +14.5 [+9.3, +23.5] ms | 5.0 | regressed |
| fresh: requests for that * | 3, n=10 | 4, n=10 | +1 [+1, +1] count | 0 | regressed |
| streamed turn: question to first text * | 152.2, n=50 | 153.2, n=50 | +0.8 [-2.5, +4.4] ms | 10.0 | unchanged |
| session check, agent not woken * | 3.9 (P95 7.5), n=200 | 3.9 (P95 8.3), n=200 | 0.0 [-0.2, +0.4] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 836.0, n=10 | 966.2, n=10 | +107.1 [+97.5, +168.7] ms | 50.0 | regressed |
| fresh: first request, Worker start * | 38.6, n=10 | 37.2, n=10 | -0.5 [-8.7, +10.6] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 82.5, n=10 | 83.5, n=10 | 0.0 [-2.2, +15.1] ms | 20.0 | unchanged |
| fresh: first turn * | 112.9, n=10 | 113.4, n=10 | -1.2 [-8.8, +21.8] ms | 20.0 | withheld |

\* Shown, never decides.

Not measured: Cloudflare CPU time (workerd's on this machine is shown on Linux); storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Intel(R) Xeon(R) Processor @ 2.30GHz, 2 cores, linux x64, Node 22.24.0, workerd 1.20261201.1. Harness 0871494. Run 4ffae8d7-c3cc-4f49-b583-3ce6ff953266, 2026-12-31T03:16:13.314Z.
