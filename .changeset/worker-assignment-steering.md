---
"mipi": patch
---

MIPI-157 PR 2: Worker assignment steering.

**Added**

- Bot and cobot messages can steer an active assignment by its ID. Delayed corrections are refused when the assignment has finished or changed. The tools report assignment IDs so a parent can target later corrections. An assignment ID without `mode: "steer"` is refused instead of queueing new work.
