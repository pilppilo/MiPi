## MiPi Bench: regressed, but 2 shown metrics got worse

- **Base:** HEAD (2af325e). **Head:** HEAD (2af325e).
- **Case:** garden-plain, seed 1, 10 paired rounds (AB, BA alternating). Per arm and round: a first turn, 5 warmup turns dropped, 20 warm turns, 5 streamed turns.
- **Fault put into the head's mock:** {"kind":"delay","ms":50}
- **Worker size, gzipped modules:** 1575.9 KiB → 1575.9 KiB (0 bytes). Exact; never decides.
- **Tolerance:** 5 ms for a warm turn, provisional
- **Got worse, never decides:** streamed turn: question to first text
- **Got worse, never decides:** fresh: first turn
- **Note:** Both arms are the same program.

| Metric | Base median | Head median | Paired change [97.9% interval] | Tolerance | Verdict |
| --- | --- | --- | --- | --- | --- |
| warm turn: question to stored answer | 19.3 (P95 23.2), n=200 | 70.6 (P95 73.8), n=200 | +51.4 [+50.9, +52.5] ms | 5.0 | regressed |
| warm turn: slowest 5, question to stored answer | 22.0, n=50 | 72.7, n=50 | +50.8 [+49.9, +51.9] ms | 5.0 | regressed |
| warm turn: question to first model request | 12.4 (P95 14.7), n=200 | 12.0 (P95 14.8), n=200 | +0.1 [-1.0, +0.5] ms | 5.0 | unchanged |
| warm turn: model request bytes * | 37,517 (P95 39,254), n=200 | 37,517 (P95 39,254), n=200 | 0 [0, 0] bytes | 0 | unchanged |
| warm turn: web socket bytes * | 3,524 (P95 3,541), n=200 | 3,525 (P95 3,542), n=200 | +1 [+1, +1] bytes | 200 | unchanged |
| streamed turn: question to first text * | 115.0, n=50 | 165.5, n=50 | +50.6 [+50.3, +51.3] ms | 10.0 | regressed |
| session check, agent not woken * | 4.4 (P95 11.9), n=200 | 4.4 (P95 12.2), n=200 | -0.1 [-0.5, +0.2] ms | 2.0 | unchanged |
| fresh: harness and workerd process start * | 710.9, n=10 | 717.8, n=10 | +6.4 [-14.1, +22.6] ms | 50.0 | unchanged |
| fresh: first request, Worker start * | 35.0, n=10 | 35.1, n=10 | -0.2 [-2.4, +3.3] ms | 20.0 | unchanged |
| fresh: connect to first snapshot, agent start * | 71.0, n=10 | 71.3, n=10 | +0.5 [-2.7, +2.3] ms | 20.0 | unchanged |
| fresh: first turn * | 62.0, n=10 | 113.5, n=10 | +51.6 [+48.9, +55.0] ms | 20.0 | regressed |

\* Shown, never decides.

Not measured: CPU time; storage rows read and written; memory; P99 (needs far more samples); reconnects and idle periods; deployed Cloudflare, real network and live model providers.

Machine: Cortex-A78, 2 cores, linux arm64, Node 22.24.0, workerd 1.20261201.1. Harness 2af325e. Run fe25a434-db42-4b35-9b5b-26608001855d, 2026-12-31T00:10:23.433Z.
