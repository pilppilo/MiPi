## MiPi Bench: withheld

- **Base:** 629c849 (629c849). **Head:** 629c849 (629c849).
- **Case:** plug-stale, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1575.9 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 6.6 ms for a warm turn. Identical builds were up to 6.6 ms apart on this host (2026-12-31)
- **Note:** Both arms are the same program.

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 53.5 (P95 60.8), n=200 | 53.2 (P95 63.8), n=200 | -0.5 [-3.8, +4.8] ms | 6.6 | unchanged |
| warm turn: slowest 5, question to stored answer | 57.7, n=50 | 59.5, n=50 | -1.2 [-2.9, +9.9] ms | 6.6 | withheld |
| warm turn: question to first model request | 16.2 (P95 20.1), n=200 | 16.0 (P95 20.4), n=200 | 0.0 [-1.1, +1.2] ms | 6.6 | unchanged |
| warm turn: model request bytes * | 90,852 (P95 102,758), n=200 | 90,852 (P95 102,758), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 8,659 (P95 8,666), n=200 | 8,659 (P95 8,666), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| warm turn: tool call, first model request to second * | 30.5 (P95 36.4), n=200 | 30.7 (P95 39.0), n=200 | +0.1 [-2.3, +3.8] ms | 2.0 | withheld |
| warm turn: requests to the plug * | 4 (P95 4), n=200 | 4 (P95 4), n=200 | 0 [0, 0] count | 0 | unchanged |
| warm turn: workerd CPU, this machine's * | 45.5, n=10 | 46.7, n=10 | +1.2 [-3.8, +3.3] ms | 2.0 | withheld |
| fresh: workerd CPU to first snapshot, this machine's * | 594.8, n=10 | 573.4, n=10 | -29.6 [-97.3, +2.6] ms | 20.0 | withheld |
| fresh: plug's first handshake and tool list * | 37.5, n=10 | 36.4, n=10 | +1.6 [-9.0, +5.0] ms | 5.0 | withheld |
| fresh: requests for that * | 3, n=10 | 3, n=10 | 0 [0, 0] count | 0 | unchanged |
| streamed turn: question to first text * | 155.0, n=50 | 157.8, n=50 | +2.8 [-2.6, +5.4] ms | 10.0 | unchanged |
| session check, agent not woken * | 3.5 (P95 6.0), n=200 | 3.7 (P95 6.8), n=200 | +0.3 [-0.1, +0.4] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 826.1, n=10 | 805.5, n=10 | -38.7 [-100.8, +38.1] ms | 50.0 | withheld |
| fresh: first request, Worker start * | 38.5, n=10 | 40.3, n=10 | -0.9 [-8.5, +7.5] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 82.4, n=10 | 79.5, n=10 | -3.3 [-12.6, +3.3] ms | 20.0 | unchanged |
| fresh: first turn * | 121.0, n=10 | 118.4, n=10 | -6.5 [-14.8, +6.7] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: Cloudflare CPU time (workerd's on this machine is shown on Linux); storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Intel(R) Xeon(R) Processor @ 2.30GHz, 2 cores, linux x64, Node 22.24.0, workerd 1.20261201.1. Harness 0871494. Run f7bd6149-96fe-418f-a327-b379a5745b51, 2026-12-31T03:14:34.686Z.
