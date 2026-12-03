---
"mipi": patch
---

Upgrade the Pi Durable dependency family to 1.8.0.

> [!WARNING]
> **One-way:** SQLite schema v3 rewrites indexed strings to plain text. Older builds cannot open migrated storage. To recover, restore the exact pre-upgrade Worker build, then restore its matching pre-upgrade backup.

**Pi Durable**

- Upgrade `chord`, `pi-ai`, `pi-codemode`, `pi-durable`, `pi-schema`, and `pi-telemetry` together from 1.7.0 to 1.8.0. Durable uses the independent `pi-images@0.1.1` dependency.
- Ledger L2 now documents both encodings of the SQLite task-kind column. MiPi uses Durable Object SQLite, so the `FileSystem.flushDir` change ([#12683](https://github.com/earendil-works/pi/issues/12683)) requires no adapter changes.

**Migration**

- SQLite schema v2 migrates to v3 on open. Before deployment, scan a copy of the lane's backup for rejected legacy indexed values, then rehearse migration and rollback on isolated storage. Keep the pre-upgrade backup through the staging soak.
