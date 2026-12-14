---
---

MIPI-153: policy and docs for reaching the owner's own computers, before any code.

**Added**

- `AGENTS.md`: the owner's paired computers are the second allowed way to run commands, beside the cloud sandbox. A PC runs Pi Durable's `pi-env agent` and dials out to MiPi. MiPi enforces the rules in the Worker: explicit project roots only, paths resolved on the PC, a sensitive-path denylist, reading on opted-in profiles, and writing or running only under a 15-minute or 1-hour grant per conversation and computer, given on an approval card. Reminder, wake, relay and bot-hop turns are refused. The tools stay listed whatever the grant, so the prompt stays cacheable. Pairing codes, tokens and grants are never exported; computer records are. The threat model is stated: commands run with the owner's OS permissions, and their network traffic bypasses the egress lock.
- `docs/pi-durable-ledger.md`: L25 (watch), remote machines use `pi-env agent` with MiPi as its gateway.

**Changed**

- `AGENTS.md`: the "No default tools" rule now lists two exceptions under one set of shared rules (optional extension, opt-in profiles only, untrusted output).
- `README.md`: says MiPi still can't touch your computer today, and describes the two planned additions: the cloud sandbox and your own computers.

**Fixed**

- Nothing.

**Pi Durable**

- No version change. Ledger: L25 added (watch). Milestone 2 of MIPI-153 promotes it to choice or internals with code markers.

**Migration**

- None. Nothing that runs changes. Not one-way.
