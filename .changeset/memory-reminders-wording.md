---
"mipi": patch
---

MIPI-32: more natural replies about memory and reminders.

**Changed**

- **Memory section.** It now tells the model that lesson ids (`m1`, `m2`, …) are only for `forget` and must never be shown to the owner, and that "what do you remember?" gets plain sentences without an explanation of how memory works. The wording is static, so the section still changes only when a lesson does.
- **`remember` and `forget`.** Their descriptions now say to call the tool straight away when the owner asks, even after reading a web page: the owner gets a card to confirm, so the model no longer asks for confirmation in chat first. A saved lesson's result marks its id as for `forget` only.
- **`schedule` result.** It still tells the model that nothing more is needed, but now as a note not to repeat, with a nudge to confirm the reminder briefly in its own words, so replies no longer echo "it runs on its own; nothing further is needed now".
- Prompts with memory or these tools change once, so their cached prompt prefix misses once on the first turn after the deploy.

**Pi Durable**

- No version change and no ledger change.

**Migration**

- None. No stored data changes; older tool results keep their old wording.
