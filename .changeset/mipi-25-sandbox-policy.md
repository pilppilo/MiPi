---
---

MIPI-25: policy and docs for the optional cloud sandbox, before any code.

**Added**

- `AGENTS.md`: MiPi's own cloud-sandbox tools (`sandbox_exec`, `sandbox_files`) are the one allowed way to run commands. They act only inside an isolated container in the owner's Cloudflare account, come from an optional extension, are offered only on profiles that opt in (never `default`), and go through the untrusted gate and the egress lock. Pi Durable's coding tools stay banned.
- `AGENTS.md`: the Durable Object classes (`MipiAgent`, and `MipiSandbox` once MIPI-25 lands), `exports` only, adding or removing a class is one-way, and an `env.<lane>.exports` block must repeat `MipiAgent`.

**Changed**

- `AGENTS.md`: core runs on the Workers free plan; the sandbox needs Workers Paid on the lane that turns it on.
- `README.md`: says MiPi still can't touch your computer, and that a planned optional cloud sandbox will run commands in a container in your Cloudflare account.

**Fixed**

- Nothing.

**Pi Durable**

- No version or ledger change.

**Migration**

- None. Nothing that runs changes. Not one-way.
