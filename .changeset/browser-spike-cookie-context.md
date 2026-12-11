---
"mipi": patch
---

MIPI-118: the staging spike harness reads cookies from the default browser context again. Production is unchanged.

**Fixed**

- Start failed at its last step, `Storage.getCookies`, with "Failed to find browser context". Chrome gives every tab a `browserContextId` in `Target.getTargets`, the default profile's included, but `Storage.getCookies` accepts only contexts listed by `Target.getBrowserContexts`. The harness now passes the tab's context only when Chrome lists it, and reads the default context otherwise. This fixes start, state and read together. Every step before it (acquire, connect, attach, navigate, evaluate, handoff) already worked on staging.

**Changed**

- Nothing outside the staging harness.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None.
