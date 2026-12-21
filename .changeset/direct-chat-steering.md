---
"mipi": patch
---

MIPI-157 PR 1: Direct chat steering.

**Changed**

- While a reply runs, Send steers at the next turn boundary. Queue for later waits until the run finishes. Rapid steers are collected together, and the composer shows Steering, Queued and Stopping.
