---
"mipi": patch
---

MIPI-129, first part: the web chat screen's code is split up before the redesign. Nothing looks or behaves differently.

**Changed**

- `ChatSession.tsx` is now only the shell. The sidebar, chat header, transcript, composer, bot details and New bot form are files of their own.
- New tests for steering (MIPI-71): a web message steered into a reminder's run, and the untrusted-content and private-data checks on a steered run.

**Pi Durable**

- None.

**Migration**

- None.
