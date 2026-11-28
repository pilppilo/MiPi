---
"mipi": minor
---

COD-257 adds bot tools for vault secrets.

**Added**

- Bots can list their granted secrets, make scoped reads, and ask the owner to approve changes. MiPi checks the current policy on approval and records denials and timeouts in the vault audit.
- Approval cards identify the secret by name and show the method, host and path.

**Changed**

- The main and default profiles offer the vault tools.

**Pi Durable**

- Vault calls use the existing self-approval flow and read their original call arguments under L14.

**Migration**

- The existing vault tables and lane key are used as before.
