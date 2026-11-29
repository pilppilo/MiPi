---
"mipi": patch
---

**Added**

- Save the agent’s default model, thinking effort, and compaction policy. A conversation can set its own values or reset them to the agent’s defaults.
- The session protocol advertises model configuration and supplies provider, model capability, and display label metadata to clients.

**Pi Durable**

- Ledger L4 covers how explicit reserve settings take precedence over automatic model reserves. Thinking effort is clamped using pi-ai’s model capabilities.
