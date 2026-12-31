## MiPi Bench: withheld

- **Base:** 629c849 (629c849). **Head:** 629c849 (629c849).
- **Case:** plug-warm, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Worker size, gzipped modules:** 1575.9 KiB → 1575.9 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 6.6 ms for a warm turn. Identical builds were up to 6.6 ms apart on this host (2026-12-31)
- **Note:** Both arms are the same program.

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 43.7 (P95 50.4), n=200 | 43.8 (P95 50.0), n=200 | +0.8 [-3.4, +2.2] ms | 6.6 | unchanged |
| warm turn: slowest 5, question to stored answer | 47.6, n=50 | 47.9, n=50 | +0.4 [-8.4, +3.6] ms | 6.6 | withheld |
| warm turn: question to first model request | 14.9 (P95 18.0), n=200 | 14.7 (P95 17.4), n=200 | 0.0 [-1.0, +0.7] ms | 6.6 | unchanged |
| warm turn: model request bytes * | 90,852 (P95 102,758), n=200 | 90,852 (P95 102,758), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 8,658 (P95 8,666), n=200 | 8,658 (P95 8,666), n=200 | 0 [0, 0] bytes | 200 | unchanged |
| warm turn: tool call, first model request to second * | 22.9 (P95 27.7), n=200 | 22.8 (P95 27.8), n=200 | +0.2 [-1.5, +0.5] ms | 2.0 | unchanged |
| warm turn: requests to the plug * | 1 (P95 1), n=200 | 1 (P95 1), n=200 | 0 [0, 0] count | 0 | unchanged |
| warm turn: workerd CPU, this machine's * | 38.1, n=10 | 39.6, n=10 | +1.1 [-4.8, +3.5] ms | 2.0 | withheld |
| fresh: workerd CPU to first snapshot, this machine's * | 527.8, n=10 | 537.3, n=10 | +6.8 [-51.3, +27.4] ms | 20.0 | withheld |
| fresh: plug's first handshake and tool list * | 27.5, n=10 | 33.7, n=10 | +2.3 [-0.1, +15.3] ms | 5.0 | withheld |
| fresh: requests for that * | 3, n=10 | 3, n=10 | 0 [0, 0] count | 0 | unchanged |
| streamed turn: question to first text * | 145.0, n=50 | 144.5, n=50 | -0.7 [-4.0, +3.3] ms | 10.0 | unchanged |
| session check, agent not woken * | 3.5 (P95 6.6), n=200 | 3.3 (P95 6.0), n=200 | -0.3 [-0.6, +0.4] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 764.4, n=10 | 766.7, n=10 | +6.4 [-19.9, +52.7] ms | 50.0 | withheld |
| fresh: first request, Worker start * | 37.0, n=10 | 35.6, n=10 | -2.3 [-5.1, +7.4] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 76.3, n=10 | 77.3, n=10 | +1.6 [-9.1, +5.4] ms | 20.0 | unchanged |
| fresh: first turn * | 97.9, n=10 | 101.9, n=10 | +0.3 [-9.1, +18.8] ms | 20.0 | unchanged |

\* Shown, never decides.

Not measured: Cloudflare CPU time (workerd's on this machine is shown on Linux); storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Intel(R) Xeon(R) Processor @ 2.30GHz, 2 cores, linux x64, Node 22.24.0, workerd 1.20261201.1. Harness 0871494. Run 95bd216f-496b-453d-905d-05cadcb16599, 2026-12-31T03:13:05.966Z.
