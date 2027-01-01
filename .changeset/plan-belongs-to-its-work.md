---
"mipi": patch
---

MIPI-282: An old plan no longer comes back in turns that have nothing to do with it.

**Changed**

- A plan now belongs to the work it was written for. It shows above the message box and in the Workbench while that work goes on, also while another bot does a part of it or its answer is on the way, and then goes, finished or not. Before, one with steps left came back whenever the chat did anything and stayed in the Workbench for good, and a finished one stayed until your next message.
- A bot can still read its old plan back and pick up the steps that are left; the plan shows again once it does.

**Fixed**

- The web app no longer guesses whether a plan is left over, or waits 5 seconds for a bot's answer: the agent says when a plan is over.

**Migration**

- None. Plans left over from before this version no longer show. Rolling back is safe: an older build ignores the new `app.handed-work` document and the plan's new field, and shows leftover plans again.
