---
"mipi": patch
---

**Added**

- Save the agent’s default model, thinking effort, and compaction policy. A conversation can set its own values or reset them to the agent’s defaults.
- The session protocol advertises model configuration and supplies provider, model capability, and display label metadata to clients.

**Fixed**

- Publish model settings from the committed values. Keep one compaction reserve override per conversation and move it when the model changes. Reset a cobot’s profile to its parent bot’s current profile.

**Pi Durable**

- Ledger L4 covers how explicit reserve settings take precedence over automatic model reserves. Thinking effort is clamped using pi-ai’s model capabilities.
