---
"mipi": patch
---

MIPI-206: Diagnostics says which tool showed each approval card, and why.

**Added**

- Each `approval.requested` event names the tool that asked and a reason code, such as `private-data`, `outside-content` or `always-asks`. A plug call also names the plug and its tool. The call's arguments, the card's words and addresses are never logged.
- The last 500 cards are kept on their own, so a busy day's other events don't push them out.

**Changed**

- Nothing about when a card shows.

**Pi Durable**

- No change.

**Migration**

- None. Cards from before the upgrade stay in the log without a tool or a reason.
