---
---

MIPI-263: MiPi Bench, a repeatable speed comparison of two commits. Development tooling only; nothing that runs changes.

**Added**

- `pnpm bench doctor`, `verify`, `quick` and `compare` (`bench/README.md`). They run two builds of MiPi side by side in workerd with a scripted model, check every answer, request and tool call first, and withhold a verdict when the noise is larger than the change.
- `pnpm check` checks the bench's types, and `pnpm test:node` runs its tests.
