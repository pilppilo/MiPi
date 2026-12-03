---
"mipi": patch
---

MIPI-102: remove the vulnerable `cross-spawn` chain and patch `ws`.

**Fixed**

- Remove the vulnerable `cross-spawn` dependency chain by running `pnpm clean` with Node. Resolve transitive `ws` dependencies below `8.23.0` ([GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)) to a patched `8.x` release (`8.23.1`).

**Pi Durable**

- No version or ledger change. Transitive `ws` (used by `@earendil-works/pi-ai`, `@earendil-works/chord` and `@earendil-works/pi-durable`) now resolves to `8.23.1`.

**Migration**

- Nothing stored changes. Not one-way.
