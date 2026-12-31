# MIPI-263: first baseline, 30 Dec 2026

Raw reports of MiPi Bench at `2af325e` (branch `mipi-263-benchmark-framework`, after the independent review) on one Linux arm64 VM: Cortex-A78, 2 cores, Node 22.24.0, workerd 1.20261201.1. Each `.json` holds every sample; the `.md` beside it is the same report as text.

- `verify/`: the nine controls. `noise.json`: this host's noise floor, 2.6 ms.
- `compare/`: `main` (`629c849`) against `mdist` (`8984591`) in both cases; `main` before and after the Pi Durable 1.12.0 upgrade; `main` against itself with a known 12 ms of CPU work added to MiPi's code (`known-12ms-slowdown.patch`).

These compare builds on one machine. They don't predict production speed.
